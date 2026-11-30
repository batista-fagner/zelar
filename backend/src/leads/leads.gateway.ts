import { WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { Server } from 'socket.io';

@WebSocketGateway({ cors: { origin: '*' } })
export class LeadsGateway {
  @WebSocketServer()
  server: Server;

  emitLeadUpdated(lead: any) {
    this.server.emit('lead:updated', lead);
  }

  // Mensagem nova (lead, IA ou operador) — a Inbox anexa na conversa aberta, sobe o contato
  // na lista, atualiza o contador de não lidas e toca o som.
  emitMessageNew(leadId: string, message: any, aiEnabled?: boolean) {
    this.server?.emit('message:new', { leadId, message, aiEnabled });
  }

  // Alguém abriu a conversa: some o "não lida" pros outros atendentes também.
  emitConversationRead(leadId: string) {
    this.server?.emit('conversation:read', { leadId });
  }

  emitLeadDeleted(leadId: string) {
    this.server.emit('lead:deleted', leadId);
  }
}
