import { Injectable, Logger, ConflictException, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { MediaFile } from '../common/entities/media-file.entity';

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private readonly supabase: SupabaseClient;
  private readonly bucket: string;

  constructor(
    @InjectRepository(MediaFile)
    private readonly repo: Repository<MediaFile>,
    private readonly config: ConfigService,
  ) {
    this.supabase = createClient(
      config.get('SUPABASE_URL') ?? '',
      config.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    );
    this.bucket = config.get('SUPABASE_STORAGE_BUCKET') ?? 'fisio-media';
  }

  async listAll(): Promise<MediaFile[]> {
    return this.repo.find({ order: { createdAt: 'DESC' } });
  }

  async findByName(name: string): Promise<MediaFile | null> {
    return this.repo.findOne({ where: { name } });
  }

  async upload(file: Express.Multer.File, name: string): Promise<MediaFile> {
    const existing = await this.findByName(name);
    if (existing) {
      throw new ConflictException(`Já existe uma mídia com o nome "${name}"`);
    }

    const ext = file.originalname.split('.').pop();
    const storagePath = `${Date.now()}-${name.replace(/\s+/g, '-')}.${ext}`;

    const { error } = await this.supabase.storage
      .from(this.bucket)
      .upload(storagePath, file.buffer, {
        contentType: file.mimetype,
        upsert: false,
      });

    if (error) {
      this.logger.error(`Erro ao fazer upload para Supabase Storage: ${error.message}`);
      throw new Error(`Falha no upload: ${error.message}`);
    }

    const { data: publicUrlData } = this.supabase.storage
      .from(this.bucket)
      .getPublicUrl(storagePath);

    const record = this.repo.create();
    record.name = name;
    record.url = publicUrlData.publicUrl;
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

    const { error } = await this.supabase.storage
      .from(this.bucket)
      .upload(storagePath, buffer, { contentType, upsert: false });
    if (error) {
      this.logger.error(`Erro ao subir arquivo da Inbox: ${error.message}`);
      throw new BadRequestException(`Falha ao subir o arquivo: ${error.message}`);
    }
    return this.supabase.storage.from(this.bucket).getPublicUrl(storagePath).data.publicUrl;
  }

  async findById(id: string): Promise<MediaFile | null> {
    return this.repo.findOne({ where: { id } });
  }

  async rename(id: string, newName: string): Promise<MediaFile> {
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

    const { error } = await this.supabase.storage
      .from(this.bucket)
      .remove([record.storagePath]);

    if (error) {
      this.logger.warn(`Erro ao remover do Storage (continuando): ${error.message}`);
    }

    await this.repo.remove(record);
  }
}
