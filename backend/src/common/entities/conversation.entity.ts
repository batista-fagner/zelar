import {
  Entity, PrimaryGeneratedColumn, Column,
  CreateDateColumn, OneToOne, JoinColumn, OneToMany,
} from 'typeorm';
import { Lead } from './lead.entity';
import { Message } from './message.entity';

@Entity('conversations')
export class Conversation {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'lead_id' })
  leadId: string;

  @Column({ name: 'ai_enabled', default: true })
  aiEnabled: boolean;

  // Última vez que alguém abriu a conversa (Inbox / card do Kanban) — base do "não lida".
  // O default NOW() só serve pra coluna nascer preenchida nas conversas que já existem
  // (senão a Inbox estrearia com tudo "não lido"); conversa nova é criada com null.
  @Column({ name: 'last_read_at', type: 'timestamp', nullable: true, default: () => 'now()' })
  lastReadAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @OneToOne(() => Lead, (l) => l.conversation)
  @JoinColumn({ name: 'lead_id' })
  lead: Lead;

  @OneToMany(() => Message, (m) => m.conversation)
  messages: Message[];
}
