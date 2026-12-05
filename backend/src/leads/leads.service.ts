import { Injectable, OnApplicationBootstrap, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, IsNull, MoreThanOrEqual, Repository } from 'typeorm';
import { Lead, LeadStage } from '../common/entities/lead.entity';
import { Conversation } from '../common/entities/conversation.entity';
import { Message } from '../common/entities/message.entity';
import { LeadStageHistory } from '../common/entities/lead-stage-history.entity';
import { DeletedLead } from '../common/entities/deleted-lead.entity';
import { Appointment } from '../common/entities/appointment.entity';
import { WhatsappConfig } from '../common/entities/whatsapp-config.entity';
import { LeadsGateway } from './leads.gateway';

// Não lida = a última mensagem é do cliente e chegou depois da última vez que alguém abriu a
// conversa. Resposta da IA ou do operador também tira do "não lida" (já foi atendida).
// Compara só horários gravados pelo banco (messages.created_at x last_read_at = NOW()) —
// leads.last_message_at vem do relógio do Node e pode estar em outro fuso no dev local.
const UNREAD_SQL = `(l.last_message_direction = 'inbound' AND EXISTS (
  SELECT 1 FROM messages mu
   WHERE mu.conversation_id = c.id AND mu.direction = 'inbound'
     AND mu.created_at > COALESCE(c.last_read_at, 'epoch'::timestamp)))`;

const COURSE_SURVEY_FORM_URL = 'https://docs.google.com/forms/d/e/1FAIpQLSdEQ2NYwHmRBzUQ3Zbp9GZvI7wuzHZ4OR-FSPnNmjUww2VfXw/viewform?usp=header';

function buildCourseSurveyMessage(name: string | null): string {
  const firstName = (name || '').split(' ')[0] || 'tudo bem';
  return `Oi, ${firstName}! 💙 Que bom que você concluiu o nosso curso de cuidador(a)! Sua opinião é muito importante pra gente continuar melhorando.\n\nVocê pode avaliar sua experiência respondendo essa pesquisa rapidinha?\n📋 ${COURSE_SURVEY_FORM_URL}`;
}

@Injectable()
export class LeadsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(LeadsService.name);
  private followupSender: ((phone: string, message: string) => Promise<void>) | null = null;

  setFollowupSender(fn: (phone: string, message: string) => Promise<void>) {
    this.followupSender = fn;
  }

  constructor(
    @InjectRepository(Lead)
    private leadsRepo: Repository<Lead>,
    @InjectRepository(Conversation)
    private conversationsRepo: Repository<Conversation>,
    @InjectRepository(Message)
    private messagesRepo: Repository<Message>,
    @InjectRepository(LeadStageHistory)
    private historyRepo: Repository<LeadStageHistory>,
    @InjectRepository(DeletedLead)
    private deletedLeadsRepo: Repository<DeletedLead>,
    @InjectRepository(Appointment)
    private appointmentsRepo: Repository<Appointment>,
    @InjectRepository(WhatsappConfig)
    private whatsappConfigRepo: Repository<WhatsappConfig>,
    private readonly leadsGateway: LeadsGateway,
  ) {}

  async onApplicationBootstrap() {
    setInterval(() => this.runFollowupJob(), 5 * 60 * 1000);
    setInterval(() => this.runInactivityFollowupJob(), 10 * 60 * 1000);

    await this.leadsRepo.query(`
      UPDATE leads l
      SET last_message_direction = (
        SELECT m.direction
        FROM messages m
        INNER JOIN conversations c ON c.id = m.conversation_id
        WHERE c.lead_id = l.id
        ORDER BY m.created_at DESC
        LIMIT 1
      )
      WHERE l.last_message_direction IS NULL
    `);
  }

  async findOrCreate(phone: string): Promise<{ lead: Lead; conversation: Conversation; isNew: boolean }> {
    let isNew = false;

    // Busca lead existente — nunca usar upsert aqui porque o TypeORM faria
    // ON CONFLICT DO UPDATE SET stage='novo_lead', resetando o funil a cada mensagem.
    let lead = await this.leadsRepo.findOne({ where: { phone } });

    if (!lead) {
      try {
        lead = await this.leadsRepo.save(this.leadsRepo.create({ phone }));
        isNew = true;
        await this.historyRepo.save({ leadId: lead.id, fromStage: null, toStage: 'novo_lead', changedBy: 'system' });
      } catch {
        // Race condition: outra requisição simultânea já inseriu — busca o que foi inserido
        lead = await this.leadsRepo.findOne({ where: { phone } });
      }
    }

    // Garante conversation sem resetar aiEnabled de uma existente
    let conversation = await this.conversationsRepo.findOne({ where: { leadId: lead!.id } });
    if (!conversation) {
      try {
        conversation = await this.conversationsRepo.save(
          // lastReadAt null = conversa nova nasce "não lida" (o default da coluna é só pro backfill).
          this.conversationsRepo.create({ leadId: lead!.id, aiEnabled: true, lastReadAt: null }),
        );
      } catch {
        conversation = await this.conversationsRepo.findOne({ where: { leadId: lead!.id } });
      }
    }

    return { lead: lead!, conversation: conversation!, isNew };
  }

  async saveMessage(
    conversationId: string,
    direction: 'inbound' | 'outbound',
    sender: string,
    content: string,
    evolutionId?: string,
    mediaUrl?: string,
    messageType?: string,
  ): Promise<Message> {
    const msg = this.messagesRepo.create({
      conversationId,
      direction,
      sender,
      content,
      evolutionId,
      ...(mediaUrl ? { mediaUrl } : {}),
      ...(messageType ? { messageType } : {}),
    });
    const saved = await this.messagesRepo.save(msg);

    const updateSet: Record<string, unknown> = { lastMessageAt: new Date(), lastMessageDirection: direction };
    // Lead voltou a responder — libera o followup de inatividade pra disparar de novo
    // numa próxima janela de silêncio, em vez de ficar bloqueado pra sempre.
    if (direction === 'inbound') updateSet.inactivityFollowupSentAt = null;

    await this.leadsRepo.createQueryBuilder()
      .update()
      .set(updateSet)
      .where('id = (SELECT lead_id FROM conversations WHERE id = :cId)', { cId: conversationId })
      .execute();

    // Tempo real da Inbox (mensagem na conversa aberta, contato sobe na lista, contador e som).
    // aiEnabled vai junto pro aviso sonoro "só conversas com a IA desligada".
    try {
      const conv = await this.conversationsRepo.findOne({ where: { id: conversationId }, select: ['id', 'leadId', 'aiEnabled'] });
      if (conv) this.leadsGateway.emitMessageNew(conv.leadId, saved, conv.aiEnabled);
    } catch {
      // tempo real é só conveniência da Inbox — nunca derruba o salvamento
    }

    return saved;
  }

  /** Quantas respostas da IA a conversa recebeu nos últimos N minutos (relógio do banco). */
  async countRecentAiReplies(conversationId: string, minutes: number): Promise<number> {
    const [row] = await this.messagesRepo.query(
      `SELECT COUNT(*)::int AS n FROM messages
        WHERE conversation_id = $1 AND sender = 'ai'
          AND created_at > NOW() - make_interval(mins => $2)`,
      [conversationId, minutes],
    );
    return row?.n ?? 0;
  }

  // Inbox: contatos que já conversaram, mais recente primeiro, com a última mensagem
  // (prévia na lista) e quantas mensagens do cliente estão sem leitura. Paginado.
  async getInbox(opts: { search?: string; filter?: string; stage?: string; offset?: number; limit?: number }) {
    const limit = Math.min(Math.max(Number(opts.limit) || 40, 1), 100);
    const offset = Math.max(Number(opts.offset) || 0, 0);
    const params: any[] = [];
    const where: string[] = ['l.last_message_at IS NOT NULL'];
    const search = opts.search?.trim();
    if (search) {
      params.push(`%${search}%`);
      const nameIdx = params.length;
      const digits = search.replace(/\D/g, '');
      if (digits.length >= 3) {
        params.push(`%${digits}%`);
        where.push(`(l.name ILIKE $${nameIdx} OR l.phone LIKE $${params.length})`);
      } else {
        where.push(`l.name ILIKE $${nameIdx}`);
      }
    }
    if (opts.filter === 'awaiting') where.push(`l.last_message_direction = 'inbound'`);
    if (opts.filter === 'unread') where.push(UNREAD_SQL);
    if (opts.filter === 'ai_off') where.push('c.ai_enabled = false');
    if (opts.filter === 'ai_on') where.push('c.ai_enabled = true');
    if (opts.stage) {
      params.push(opts.stage);
      where.push(`l.stage = $${params.length}`);
    }
    params.push(limit + 1, offset);
    const rows = await this.leadsRepo.query(
      `SELECT l.id, l.name, l.phone, l.stage, l.labels,
              l.last_message_at AS "lastMessageAt", l.last_message_direction AS "lastMessageDirection",
              c.ai_enabled AS "aiEnabled",
              m.content AS "lastContent", m.message_type AS "lastType", m.sender AS "lastSender",
              (${UNREAD_SQL}) AS "unread", COALESCE(u.n, 0) AS "unreadCount"
         FROM leads l
         LEFT JOIN conversations c ON c.lead_id = l.id
         LEFT JOIN LATERAL (
           SELECT content, message_type, sender FROM messages
            WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1
         ) m ON true
         LEFT JOIN LATERAL (
           -- quantas mensagens do cliente chegaram depois da última leitura/resposta
           SELECT count(*)::int AS n FROM messages mi
            WHERE mi.conversation_id = c.id AND mi.direction = 'inbound'
              AND mi.created_at > GREATEST(
                COALESCE(c.last_read_at, 'epoch'::timestamp),
                COALESCE((SELECT max(mo.created_at) FROM messages mo WHERE mo.conversation_id = c.id AND mo.direction = 'outbound'), 'epoch'::timestamp))
         ) u ON ${UNREAD_SQL}
        WHERE ${where.join(' AND ')}
        ORDER BY l.last_message_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const hasMore = rows.length > limit;
    return { data: rows.slice(0, limit).map((r: any) => ({ ...r, lastContent: r.lastContent?.slice(0, 200) ?? null })), hasMore };
  }

  // Quantas conversas estão não lidas (número ao lado de "Inbox" no menu e no título da aba).
  async inboxUnreadCount(): Promise<number> {
    const [row] = await this.leadsRepo.query(
      `SELECT count(*)::int AS n FROM leads l JOIN conversations c ON c.lead_id = l.id WHERE ${UNREAD_SQL}`,
    );
    return row?.n ?? 0;
  }

  // Alguém abriu a conversa (Inbox ou card do Kanban): some o "não lida" pra todos os atendentes.
  async markRead(leadId: string): Promise<void> {
    await this.conversationsRepo.query(`UPDATE conversations SET last_read_at = NOW() WHERE lead_id = $1`, [leadId]);
    this.leadsGateway.emitConversationRead(leadId);
  }

  // Ordem do funil — fonte única de verdade para proteção de regressão.
  // perdido = 2 (mesmo nível de aguardando_pagamento): estado negativo, não é posição de funil.
  private static readonly STAGE_ORDER: Record<string, number> = {
    novo_lead: 0, em_atendimento: 1, aguardando_pagamento: 2,
    pagamento_confirmado: 3, matriculado: 4, perdido: 2,
  };

  async updateStage(leadId: string, toStage: LeadStage, changedBy: string): Promise<Lead> {
    const lead = await this.leadsRepo.findOneOrFail({ where: { id: leadId } });
    const fromStage = lead.stage;

    if (fromStage === toStage) return lead;

    // PROTEÇÃO CENTRALIZADA (fonte única): só o operador pode regredir/mover livremente.
    // IA e sistema NUNCA regridem um card — bloqueia em qualquer caminho que chame updateStage.
    // Exceção: sair de "perdido" nunca é regressão de verdade — perdido não é uma posição
    // real do funil, é só um estado negativo (ver STAGE_ORDER acima).
    if (changedBy !== 'operator' && fromStage !== 'perdido') {
      const fromOrder = LeadsService.STAGE_ORDER[fromStage] ?? 0;
      const toOrder = LeadsService.STAGE_ORDER[toStage] ?? 0;
      if (toOrder < fromOrder) {
        this.logger.warn(`[STAGE] Regressão bloqueada (${changedBy}): ${fromStage}(${fromOrder}) → ${toStage}(${toOrder}) — só o operador pode mover o card para trás`);
        return lead;
      }
      // pagamento_confirmado nunca pode ser setado pela IA (só operador/webhook 'system')
      if (toStage === 'pagamento_confirmado' && changedBy === 'ai') {
        this.logger.warn(`[STAGE] pagamento_confirmado bloqueado para a IA — exclusivo do operador/webhook`);
        return lead;
      }
    }

    lead.stage = toStage;
    if (toStage === 'matriculado' && !lead.matriculadoAt) {
      lead.matriculadoAt = new Date();
    }
    await this.leadsRepo.save(lead);

    await this.historyRepo.save({ leadId, fromStage, toStage, changedBy });

    return lead;
  }

  async update(leadId: string, data: Partial<Lead>): Promise<Lead> {
    await this.leadsRepo.update(leadId, data);
    return this.leadsRepo.findOneOrFail({ where: { id: leadId } });
  }

  // Colunas de lead para listagens (Kanban, Dashboard) — tudo menos ai_context, o histórico
  // da IA (até ~90% do tamanho da tabela), que a tela nunca usa. Economiza egress do Supabase.
  private listSelect(): Record<string, true> {
    return Object.fromEntries(
      this.leadsRepo.metadata.columns
        .map((c) => c.propertyName)
        .filter((p) => p !== 'aiContext')
        .map((p) => [p, true]),
    );
  }

  async findAll(): Promise<Lead[]> {
    return this.leadsRepo.find({ select: this.listSelect(), order: { lastMessageAt: 'DESC' } });
  }

  async findOne(id: string): Promise<Lead | null> {
    return this.leadsRepo.findOne({ where: { id } });
  }

  async findByPhones(phones: string[]): Promise<Map<string, string>> {
    if (!phones.length) return new Map();
    // Compara só dígitos — o phone no banco pode ter +, espaços, traços
    // regexp_replace remove tudo que não é dígito para comparar
    const leads = await this.leadsRepo.createQueryBuilder('lead')
      .select(['lead.phone', 'lead.name'])
      .where(
        `regexp_replace(lead.phone, '\\D', '', 'g') IN (:...phones)
         OR regexp_replace(lead.phone, '\\D', '', 'g') IN (:...phonesNoPrefix)`,
        {
          phones,
          phonesNoPrefix: phones.map(p => p.startsWith('55') && p.length > 11 ? p.slice(2) : p),
        },
      )
      .getMany();
    // Indexa por dígitos normalizados para facilitar o match
    const result = new Map<string, string>();
    for (const lead of leads) {
      const digits = lead.phone.replace(/\D/g, '');
      result.set(digits, lead.name ?? '');
      if (!digits.startsWith('55')) result.set(`55${digits}`, lead.name ?? '');
      else result.set(digits.slice(2), lead.name ?? '');
    }
    return result;
  }

  async getConversationWithMessages(leadId: string) {
    return this.conversationsRepo.findOne({
      where: { leadId },
      relations: ['messages'],
      order: { messages: { createdAt: 'ASC' } } as any,
    });
  }

  async getHistory(leadId: string) {
    return this.historyRepo.find({
      where: { leadId },
      order: { createdAt: 'ASC' },
    });
  }

  async toggleAi(leadId: string, enabled: boolean): Promise<void> {
    const conversation = await this.conversationsRepo.findOne({ where: { leadId } });
    if (conversation) {
      conversation.aiEnabled = enabled;
      await this.conversationsRepo.save(conversation);
    }
  }

  async updateName(leadId: string, name: string): Promise<Lead> {
    const lead = await this.leadsRepo.findOneOrFail({ where: { id: leadId } });
    lead.name = name.trim() || null;
    return this.leadsRepo.save(lead);
  }

  /** Busca lead + conversa pelo telefone SEM criar (usado nas mensagens do operador). */
  async findExistingByPhone(phone: string): Promise<{ lead: Lead; conversation: Conversation | null } | null> {
    const lead = await this.leadsRepo.findOne({ where: { phone } });
    if (!lead) return null;
    const conversation = await this.conversationsRepo.findOne({ where: { leadId: lead.id } });
    return { lead, conversation };
  }

  async getAiEnabled(leadId: string): Promise<boolean> {
    const conversation = await this.conversationsRepo.findOne({ where: { leadId } });
    return conversation?.aiEnabled ?? true;
  }

  async deleteLead(leadId: string, reason: string): Promise<void> {
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    if (!lead) return;

    const conversation = await this.conversationsRepo.findOne({ where: { leadId } });
    let messagesSnapshot: any[] = [];
    if (conversation) {
      messagesSnapshot = await this.messagesRepo.find({
        where: { conversationId: conversation.id },
        order: { createdAt: 'ASC' },
      });
    }
    const historySnapshot = await this.historyRepo.find({ where: { leadId }, order: { createdAt: 'ASC' } });

    await this.deletedLeadsRepo.save({
      originalLeadId: lead.id,
      phone: lead.phone,
      name: lead.name,
      stage: lead.stage,
      deletionReason: reason || 'Sem motivo informado',
      leadSnapshot: {
        lead,
        conversation,
        messages: messagesSnapshot,
        stageHistory: historySnapshot,
      },
    });

    if (conversation) {
      await this.messagesRepo.delete({ conversationId: conversation.id });
      await this.conversationsRepo.delete({ leadId });
    }
    await this.historyRepo.delete({ leadId });
    await this.leadsRepo.delete(leadId);
  }

  async runFollowupJob() {
    if (!this.followupSender) return;
    const config = await this.whatsappConfigRepo.findOne({ where: {} });
    if (!config?.followupDelayMinutes || !config?.followupMessage) return;

    const cutoff = new Date(Date.now() - config.followupDelayMinutes * 60 * 1000);
    const leads = await this.leadsRepo.find({
      where: { stage: 'pagamento_confirmado' as LeadStage, followupSentAt: IsNull() },
    });

    for (const lead of leads) {
      // Fluxo 1 (cuidador): o formulário só é enviado quando um cuidador aceita e é
      // designado — antes disso não existe "formulário" pra perguntar se preencheu.
      if (lead.activeFlow === 'fluxo_1' && !(lead.labels ?? []).includes('cuidador_designado')) continue;

      const stageHistory = await this.historyRepo.findOne({
        where: { leadId: lead.id, toStage: 'pagamento_confirmado' as LeadStage },
        order: { createdAt: 'DESC' },
      });
      if (!stageHistory || stageHistory.createdAt > cutoff) continue;

      try {
        await this.followupSender(lead.phone, config.followupMessage);
        await this.leadsRepo.update(lead.id, { followupSentAt: new Date() });
        this.logger.log(`[FOLLOWUP] Enviado para ${lead.phone}`);
      } catch (err) {
        this.logger.error(`[FOLLOWUP] Falha para ${lead.phone}: ${err.message}`);
      }
    }
  }

  // Followup de inatividade — dispara durante o atendimento (fluxo 1, 2 ou 3), quando o
  // lead some sem responder. Independente do followup pós-pagamento acima.
  async runInactivityFollowupJob() {
    if (!this.followupSender) return;
    const config = await this.whatsappConfigRepo.findOne({ where: {} });
    if (config?.inactivityFollowupEnabled === false) return;
    if (!config?.inactivityFollowupMinutes || !config?.inactivityFollowupMessage) return;

    const cutoff = new Date(Date.now() - config.inactivityFollowupMinutes * 60 * 1000);
    const leads = await this.leadsRepo
      .createQueryBuilder('lead')
      .where('lead.stage IN (:...stages)', { stages: ['novo_lead', 'em_atendimento'] })
      .andWhere('lead.active_flow IN (:...flows)', { flows: ['fluxo_1', 'fluxo_2', 'fluxo_3'] })
      .andWhere('lead.last_message_direction = :dir', { dir: 'outbound' })
      .andWhere('lead.inactivity_followup_sent_at IS NULL')
      .andWhere('lead.last_message_at < :cutoff', { cutoff })
      .getMany();

    for (const lead of leads) {
      try {
        await this.followupSender(lead.phone, config.inactivityFollowupMessage);
        await this.leadsRepo.update(lead.id, { inactivityFollowupSentAt: new Date() });
        this.logger.log(`[FOLLOWUP-INATIVIDADE] Enviado para ${lead.phone}`);
      } catch (err) {
        this.logger.error(`[FOLLOWUP-INATIVIDADE] Falha para ${lead.phone}: ${err.message}`);
      }
    }
  }

  // Pesquisa de satisfação do curso (fluxo 3) — disparada manualmente pelo operador
  // quando marca o curso como concluído no card do lead (stage 'matriculado').
  async completeCourse(leadId: string): Promise<Lead> {
    const lead = await this.leadsRepo.findOneOrFail({ where: { id: leadId } });

    if (!lead.courseCompletedAt) {
      lead.courseCompletedAt = new Date();
      await this.leadsRepo.save(lead);
    }

    if (!lead.courseSurveySentAt && this.followupSender) {
      try {
        await this.followupSender(lead.phone, buildCourseSurveyMessage(lead.name));
        lead.courseSurveySentAt = new Date();
        await this.leadsRepo.save(lead);
        this.logger.log(`[PESQUISA-CURSO] Enviada para ${lead.phone}`);
      } catch (err) {
        this.logger.error(`[PESQUISA-CURSO] Falha para ${lead.phone}: ${err.message}`);
      }
    }

    return lead;
  }

  async updateInactivityFollowupConfig(minutes: number, message: string, enabled?: boolean): Promise<void> {
    const config = await this.whatsappConfigRepo.findOne({ where: {} });
    if (config) {
      const patch: Partial<WhatsappConfig> = { inactivityFollowupMinutes: minutes, inactivityFollowupMessage: message };
      if (typeof enabled === 'boolean') patch.inactivityFollowupEnabled = enabled;
      await this.whatsappConfigRepo.update(config.id, patch);
    }
  }

  async getInactivityFollowupConfig(): Promise<{ minutes: number; message: string; enabled: boolean }> {
    const config = await this.whatsappConfigRepo.findOne({ where: {} });
    return {
      minutes: config?.inactivityFollowupMinutes ?? 60,
      message: config?.inactivityFollowupMessage ?? 'Olá! Ainda está por aí? Fico à disposição pra continuar te ajudando 😊',
      enabled: config?.inactivityFollowupEnabled ?? true,
    };
  }

  async updateFollowupConfig(delayMinutes: number, message: string): Promise<void> {
    const config = await this.whatsappConfigRepo.findOne({ where: {} });
    if (config) {
      await this.whatsappConfigRepo.update(config.id, { followupDelayMinutes: delayMinutes, followupMessage: message });
    }
  }

  async getFollowupConfig(): Promise<{ delayMinutes: number; message: string }> {
    const config = await this.whatsappConfigRepo.findOne({ where: {} });
    return {
      delayMinutes: config?.followupDelayMinutes ?? 60,
      message: config?.followupMessage ?? 'Olá! Já conseguiu preencher o formulário de matrícula? 😊',
    };
  }

  async findDeleted(): Promise<DeletedLead[]> {
    return this.deletedLeadsRepo.find({ order: { deletedAt: 'DESC' } });
  }

  async findOneDeleted(id: string): Promise<DeletedLead | null> {
    return this.deletedLeadsRepo.findOne({ where: { id } });
  }

  async getDashboard(period: '7' | '30' | '90' | 'all' = 'all') {
    // Calcula data de corte
    const now = new Date();
    let since: Date | null = null;
    if (period !== 'all') {
      const days = parseInt(period, 10);
      since = new Date(now.getTime() - days * 86400000);
    }

    // 1. Carrega leads do período (filtrados por createdAt se aplicável)
    const leads = since
      ? await this.leadsRepo.find({ select: this.listSelect(), where: { createdAt: MoreThanOrEqual(since) } })
      : await this.leadsRepo.find({ select: this.listSelect() });

    // 2. Funil — contagem por stage
    const stages: LeadStage[] = ['novo_lead', 'em_atendimento', 'aguardando_pagamento', 'pagamento_confirmado', 'matriculado', 'perdido'];
    const byStage: Record<string, number> = {};
    for (const s of stages) byStage[s] = 0;
    for (const lead of leads) {
      if (byStage[lead.stage] !== undefined) byStage[lead.stage]++;
    }

    const total = leads.length;
    const agendadoCount = byStage['pagamento_confirmado'] + byStage['matriculado'];
    const perdidoCount = byStage['perdido'];
    const conversionRate = total > 0 ? +(agendadoCount / total * 100).toFixed(1) : 0;
    const lossRate = total > 0 ? +(perdidoCount / total * 100).toFixed(1) : 0;

    // 3. Qualificados — leads com tag "qualificado"
    let qualifiedCount = 0;
    for (const lead of leads) {
      if ((lead.labels ?? []).includes('qualificado')) qualifiedCount++;
    }
    const qualifiedRate = total > 0 ? +(qualifiedCount / total * 100).toFixed(1) : 0;

    // 4. Tempo médio por stage usando lead_stage_history
    const leadIds = leads.map(l => l.id);
    const histories = leadIds.length > 0
      ? await this.historyRepo.createQueryBuilder('h')
          .where('h.leadId IN (:...ids)', { ids: leadIds })
          .orderBy('h.leadId', 'ASC')
          .addOrderBy('h.createdAt', 'ASC')
          .getMany()
      : [];

    const historyByLead = new Map<string, LeadStageHistory[]>();
    for (const h of histories) {
      const list = historyByLead.get(h.leadId) ?? [];
      list.push(h);
      historyByLead.set(h.leadId, list);
    }

    const stageTimeSum: Record<string, number> = {};
    const stageTimeCount: Record<string, number> = {};
    for (const s of stages) { stageTimeSum[s] = 0; stageTimeCount[s] = 0; }

    for (const lead of leads) {
      const leadHistory = historyByLead.get(lead.id) ?? [];
      if (leadHistory.length === 0) continue;

      for (let i = 0; i < leadHistory.length; i++) {
        const current = leadHistory[i];
        const next = leadHistory[i + 1];
        const enteredAt = current.createdAt.getTime();
        const exitedAt = next ? next.createdAt.getTime() : now.getTime();
        const hours = (exitedAt - enteredAt) / (1000 * 60 * 60);
        const stage = current.toStage;
        if (stageTimeSum[stage] !== undefined) {
          stageTimeSum[stage] += hours;
          stageTimeCount[stage]++;
        }
      }
    }

    const avgTimePerStage: Record<string, string> = {};
    for (const s of stages) {
      if (stageTimeCount[s] === 0) {
        avgTimePerStage[s] = '—';
      } else {
        const avgHours = stageTimeSum[s] / stageTimeCount[s];
        avgTimePerStage[s] = formatDuration(avgHours);
      }
    }

    // 5. Leads esfriando — novo_lead sem mensagem há mais de 2 dias
    const activeLeads = await this.leadsRepo.find({
      select: this.listSelect(),
      where: [{ stage: 'novo_lead' as LeadStage }, { stage: 'em_atendimento' as LeadStage }],
    });

    const coolingLeads = activeLeads
      .filter((lead) => {
        const lastContact = lead.lastMessageAt ?? lead.createdAt;
        const hoursSince = (now.getTime() - new Date(lastContact).getTime()) / (1000 * 60 * 60);
        return hoursSince >= 48;
      })
      .map((lead) => {
        const lastContact = lead.lastMessageAt ?? lead.createdAt;
        const hoursSince = (now.getTime() - new Date(lastContact).getTime()) / (1000 * 60 * 60);
        return {
          id: lead.id,
          name: lead.name,
          phone: lead.phone,
          stage: lead.stage,
          lastContactAt: lastContact,
          daysSince: Math.floor(hoursSince / 24),
        };
      })
      .sort((a, b) => b.daysSince - a.daysSince);

    // 6. Agendamentos de hoje (timezone São Paulo)
    const todayStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const startOfDay = new Date(`${todayStr}T00:00:00-03:00`);
    const endOfDay = new Date(`${todayStr}T23:59:59-03:00`);

    const todayAppointmentsRaw = await this.appointmentsRepo.find({
      where: { startDateTime: Between(startOfDay, endOfDay) },
      order: { startDateTime: 'ASC' },
    });

    const todayAppointments = todayAppointmentsRaw.map((a) => ({
      id: a.id,
      clientName: a.clientName,
      clientPhone: a.clientPhone,
      service: a.service,
      status: a.status,
      startDateTime: a.startDateTime,
    }));

    // 7. Leads sem resposta — última mensagem foi enviada por nós há mais de 8h
    const noReplyThreshold = new Date(now.getTime() - 1 * 60 * 60 * 1000);
    const activeStagesForNoReply: LeadStage[] = ['novo_lead', 'em_atendimento'];

    const activeForNoReply = await this.leadsRepo.find({
      select: this.listSelect(),
      where: activeStagesForNoReply.map((s) => ({ stage: s })),
    });

    const noReplyLeads: any[] = [];
    if (activeForNoReply.length > 0) {
      const conversations = await this.conversationsRepo
        .createQueryBuilder('conv')
        .where('conv.leadId IN (:...ids)', { ids: activeForNoReply.map((l) => l.id) })
        .getMany();
      const convByLead = new Map(conversations.map((c) => [c.leadId, c]));

      for (const lead of activeForNoReply) {
        const conv = convByLead.get(lead.id);
        if (!conv) continue;
        const lastMsg = await this.messagesRepo.findOne({
          where: { conversationId: conv.id },
          order: { createdAt: 'DESC' },
        });
        if (!lastMsg) continue;
        if (lastMsg.direction !== 'outbound') continue;
        if (lastMsg.createdAt >= noReplyThreshold) continue;

        const hoursSince = (now.getTime() - new Date(lastMsg.createdAt).getTime()) / (1000 * 60 * 60);
        noReplyLeads.push({
          id: lead.id,
          name: lead.name,
          phone: lead.phone,
          stage: lead.stage,
          lastSentAt: lastMsg.createdAt,
          hoursSince: Math.floor(hoursSince),
        });
      }
      noReplyLeads.sort((a, b) => b.hoursSince - a.hoursSince);
    }

    return {
      period,
      total,
      byStage,
      conversionRate,
      lossRate,
      qualifiedCount,
      qualifiedRate,
      avgTimePerStage,
      coolingLeads,
      todayAppointments,
      noReplyLeads,
    };
  }
}

function formatDuration(hours: number): string {
  if (hours < 1) {
    const mins = Math.round(hours * 60);
    return `${mins}min`;
  }
  if (hours < 24) {
    return `${hours.toFixed(1)}h`;
  }
  const days = Math.floor(hours / 24);
  const remainder = Math.round(hours - days * 24);
  if (remainder === 0) return `${days} ${days === 1 ? 'dia' : 'dias'}`;
  return `${days} ${days === 1 ? 'dia' : 'dias'} ${remainder}h`;
}
