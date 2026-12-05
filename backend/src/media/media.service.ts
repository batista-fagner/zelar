import { Injectable, Logger, ConflictException, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { MediaFile } from '../common/entities/media-file.entity';

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly publicUrl: string;

  constructor(
    @InjectRepository(MediaFile)
    private readonly repo: Repository<MediaFile>,
    private readonly config: ConfigService,
  ) {
    // Cloudflare R2 (compatível com S3 — mesmo cliente, só troca o endpoint).
    // Migrado do Supabase Storage em dez/2026: o projeto estourou a cota grátis de
    // egress e o Storage foi bloqueado (402) — catálogo/PIX pararam de chegar.
    // R2 não cobra egress. Mesmo padrão do fisio-secretary.
    this.s3 = new S3Client({
      region: 'auto',
      endpoint: `https://${config.get('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: config.get('R2_ACCESS_KEY_ID') ?? '',
        secretAccessKey: config.get('R2_SECRET_ACCESS_KEY') ?? '',
      },
    });
    this.bucket = config.get('R2_BUCKET') ?? 'zelar-media';
    // URL pública do bucket (domínio custom ou r2.dev), sem barra no final.
    this.publicUrl = (config.get('R2_PUBLIC_URL') ?? '').replace(/\/$/, '');
  }

  private async putObject(key: string, body: Buffer, contentType: string): Promise<string> {
    await this.s3.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
    return `${this.publicUrl}/${key}`;
  }

  async listAll(): Promise<MediaFile[]> {
    return this.repo.find({ order: { createdAt: 'DESC' } });
  }

  async findByName(name: string): Promise<MediaFile | null> {
    return this.repo.findOne({ where: { name } });
  }

  // A IA busca a mídia pelo nome com match exato (case-sensitive) — um nome fora do
  // padrão (maiúscula, espaço, acento) nunca vai bater com o que o prompt pede.
  private validateName(name: string): void {
    if (/[A-Z]/.test(name)) {
      throw new BadRequestException(`Nome deve ser todo minúsculo (encontrado: "${name}")`);
    }
    if (/\s/.test(name)) {
      throw new BadRequestException(`Nome não pode ter espaços — use traço para separar palavras (ex: "curso-zelar")`);
    }
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
      throw new BadRequestException(`Nome só pode ter letras minúsculas, números e traço simples entre palavras — sem acento, underline ou traço duplo/nas pontas`);
    }
  }

  async upload(file: Express.Multer.File, name: string): Promise<MediaFile> {
    this.validateName(name);
    const existing = await this.findByName(name);
    if (existing) {
      throw new ConflictException(`Já existe uma mídia com o nome "${name}"`);
    }

    const ext = file.originalname.split('.').pop();
    const storagePath = `${Date.now()}-${name.replace(/\s+/g, '-')}.${ext}`;

    let url: string;
    try {
      url = await this.putObject(storagePath, file.buffer, file.mimetype);
    } catch (err: any) {
      this.logger.error(`Erro ao fazer upload para R2: ${err.message}`);
      throw new Error(`Falha no upload: ${err.message}`);
    }

    const record = this.repo.create();
    record.name = name;
    record.url = url;
    record.storagePath = storagePath;
    record.mimeType = file.mimetype;
    record.size = file.size;

    return this.repo.save(record);
  }

  // Arquivo ENVIADO pelo operador na Inbox (foto, vídeo, PDF, áudio gravado) — sobe antes
  // pra uazapi baixar pela URL e pra ficar visível/tocável no histórico do CRM.
  async uploadOutboundFile(buffer: Buffer, leadId: string, mimeType: string, fileName?: string): Promise<string> {
    const contentType = (mimeType || 'application/octet-stream').split(';')[0].trim();
    const fromName = fileName?.includes('.') ? fileName.split('.').pop()!.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) : '';
    // "audio/webm;codecs=opus" → "webm" (o split(';') acima já tirou os parâmetros)
    const fromMime = contentType.split('/').pop()?.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'bin';
    const ext = fromName || fromMime;
    const storagePath = `outbound/${leadId}/${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;

    try {
      return await this.putObject(storagePath, buffer, contentType);
    } catch (err: any) {
      this.logger.error(`Erro ao subir arquivo da Inbox: ${err.message}`);
      throw new BadRequestException(`Falha ao subir o arquivo: ${err.message}`);
    }
  }

  async findById(id: string): Promise<MediaFile | null> {
    return this.repo.findOne({ where: { id } });
  }

  async rename(id: string, newName: string): Promise<MediaFile> {
    this.validateName(newName);
    const record = await this.repo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Mídia não encontrada');

    const conflict = await this.findByName(newName);
    if (conflict && conflict.id !== id) {
      throw new ConflictException(`Já existe uma mídia com o nome "${newName}"`);
    }

    record.name = newName;
    return this.repo.save(record);
  }

  async delete(id: string): Promise<void> {
    const record = await this.repo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Mídia não encontrada');

    try {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: record.storagePath }));
    } catch (err: any) {
      this.logger.warn(`Erro ao remover do Storage (continuando): ${err.message}`);
    }

    await this.repo.remove(record);
  }
}
