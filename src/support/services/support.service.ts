import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ILike, In, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { TicketPriority, TicketStatus, TransactionStatus, UserRole, UserStatus } from '@vtu/types';
import { SupportTicket } from '../entities/support-ticket.entity';
import { SupportMessage, SupportAuthorRole } from '../entities/support-message.entity';
import { User } from '../../users/entities/user.entity';
import { hasAnyRole } from '../../users/user-roles';
import { NotificationsService } from '../../notifications/services/notifications.service';
import { SettingsService } from '../../settings/services/settings.service';
import { SUPPORT_CATEGORIES } from '../support.constants';
import { WhatsAppSenderService } from './whatsapp-sender.service';
import { TransactionsService } from '../../transactions/services/transactions.service';
import { WalletsService } from '../../wallets/services/wallets.service';
import { ReconciliationService } from '../../reconciliation/services/reconciliation.service';

export interface CreateTicketInput {
  subject: string;
  message: string;
  category?: string;
  priority?: string;
}

export interface TicketSummary extends SupportTicket {
  messageCount: number;
}

export interface AdminTicketSummary extends TicketSummary {
  customerName: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
}

export interface TicketThread {
  ticket: SupportTicket;
  messages: SupportMessage[];
}

export interface AdminTicketThread extends TicketThread {
  customer: {
    id: string;
    name: string;
    email: string;
    phone: string;
  } | null;
}

/**
 * What a support agent needs to answer a ticket: who the customer is, what is
 * in their wallet and what they did recently. Read-only.
 */
export interface CustomerSnapshot {
  customer: {
    id: string;
    name: string;
    email: string;
    phone: string;
    status: string;
    joinedAt: Date;
    walletBalance: number | null;
  } | null;
  stats: {
    totalCount: number;
    successCount: number;
    pendingCount: number;
    failedCount: number;
    monthCount: number;
    totalSpendKobo: number;
  } | null;
  transactions: {
    id: string;
    internalReference: string;
    serviceType: string;
    status: string;
    amount: number;
    totalAmount: number;
    createdAt: Date;
  }[];
}

/** Everything a support agent needs to explain one transaction. Read-only. */
export interface SupportTransactionDetail {
  id: string;
  internalReference: string;
  serviceType: string;
  status: string;
  amount: number;
  fee: number;
  discount: number;
  totalAmount: number;
  providerId: string | null;
  providerReference: string | null;
  failureReason: string | null;
  requestPayload: Record<string, unknown> | null;
  responsePayload: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  customer: { id: string; name: string; email: string; phone: string } | null;
  /** True while the transaction can still be checked with the provider. */
  canReconcile: boolean;
  reconciliation: {
    id: string;
    previousStatus: string;
    providerStatus: string | null;
    actionTaken: string;
    metadata: Record<string, unknown> | null;
    createdAt: Date;
  }[];
}

/** One row of a support staff lookup by phone, email or username. */
export interface CustomerSearchResult {
  id: string;
  name: string;
  email: string;
  phone: string;
  username: string | null;
  status: string;
  joinedAt: Date;
  walletBalance: number | null;
}

export interface SupportLine {
  id: string;
  label: string;
  /** Digits with country code, e.g. 2348012345678. */
  number: string;
  active: boolean;
}

export interface SupportLineInput {
  id?: string;
  label?: string;
  number: string;
  active?: boolean;
}

export interface SupportContact {
  /** Digits of the first active line; kept so older clients still show a line. */
  whatsappNumber: string | null;
  /** Active WhatsApp lines a request can be routed to. */
  whatsappNumbers: { id: string; label: string; number: string }[];
  /** True when the server can deliver to the line itself (WhatsApp Cloud API). */
  directDelivery: boolean;
}

export interface SupportAdminSettings extends SupportContact {
  /** Every configured line, including paused ones. */
  lines: SupportLine[];
  /** Requests routed to each line today. */
  todayCounts: Record<string, number>;
}

export interface WhatsAppHandoff {
  /** True when WhatsApp delivered the message without the customer pressing send. */
  delivered: boolean;
  line: { id: string; label: string; number: string };
  /** wa.me link that finishes the hand-off from the customer's own WhatsApp. */
  link: string;
}

const SUPPORT_CONTACT_KEY = 'support_contact';
const SUPPORT_LINES_KEY = 'support_whatsapp_lines';
const SUPPORT_ROUTING_KEY = 'support_whatsapp_routing';
const MAX_SUPPORT_LINES = 10;

@Injectable()
export class SupportService {
  private readonly logger = new Logger(SupportService.name);

  constructor(
    @InjectRepository(SupportTicket)
    private readonly ticketRepo: Repository<SupportTicket>,
    @InjectRepository(SupportMessage)
    private readonly messageRepo: Repository<SupportMessage>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly whatsapp: WhatsAppSenderService,
    private readonly transactions: TransactionsService,
    private readonly wallets: WalletsService,
    private readonly reconciliation: ReconciliationService,
  ) {}

  // ── contact channels ───────────────────────────────────────────

  /** Public support channels: the active WhatsApp lines, in configured order. */
  async getContact(): Promise<SupportContact> {
    const lines = await this.getLines();
    const active = lines.filter((line) => line.active);
    return {
      whatsappNumber: active[0]?.number ?? null,
      whatsappNumbers: active.map(({ id, label, number }) => ({ id, label, number })),
      directDelivery: this.whatsapp.isConfigured(),
    };
  }

  async getAdminSettings(): Promise<SupportAdminSettings> {
    const [lines, routing] = await Promise.all([this.getLines(), this.routingState()]);
    const active = lines.filter((line) => line.active);
    return {
      whatsappNumber: active[0]?.number ?? null,
      whatsappNumbers: active.map(({ id, label, number }) => ({ id, label, number })),
      directDelivery: this.whatsapp.isConfigured(),
      lines,
      todayCounts: routing.counts,
    };
  }

  async updateLines(input: SupportLineInput[]): Promise<SupportAdminSettings> {
    if (input.length > MAX_SUPPORT_LINES) {
      throw new BadRequestException(`You can add up to ${MAX_SUPPORT_LINES} WhatsApp numbers`);
    }

    const seen = new Set<string>();
    const lines: SupportLine[] = [];

    for (const raw of input) {
      const number = this.normalizeNumber(raw.number);
      if (!number) continue;
      if (number.length < 7 || number.length > 15) {
        throw new BadRequestException(
          `"${raw.number}" is not a valid WhatsApp number with country code, e.g. +234 801 234 5678`,
        );
      }
      if (seen.has(number)) continue; // the same line twice: keep the first
      seen.add(number);
      lines.push({
        id: raw.id?.trim() || randomUUID(),
        label: (raw.label ?? '').trim().slice(0, 40),
        number,
        active: raw.active !== false,
      });
    }

    await this.settings.set(SUPPORT_LINES_KEY, lines, 'Support WhatsApp lines');
    // The list is the only source of truth now; forget the old single line.
    await this.settings.set(SUPPORT_CONTACT_KEY, { whatsappNumber: null }, 'Support WhatsApp line');

    // Drop routing counts for lines that no longer exist.
    const routing = await this.routingState();
    const ids = new Set(lines.map((line) => line.id));
    const counts = Object.fromEntries(
      Object.entries(routing.counts).filter(([id]) => ids.has(id)),
    );
    await this.settings.set(
      SUPPORT_ROUTING_KEY,
      { day: routing.day, counts },
      'Support WhatsApp routing',
    );

    return this.getAdminSettings();
  }

  /**
   * Route one request to the least busy line today and send it there. Without
   * WhatsApp Cloud API credentials the customer finishes the hand-off with the
   * wa.me link, so their message still reaches the routed line.
   */
  async submitWhatsapp(
    userId: string,
    input: { category: string; message: string },
  ): Promise<WhatsAppHandoff> {
    await this.assertNotSupportStaff(userId);
    const lines = (await this.getLines()).filter((line) => line.active);
    if (!lines.length) {
      throw new BadRequestException('WhatsApp support is not available right now');
    }

    const message = input.message.trim();
    const line = await this.pickLine(lines);
    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: ['id', 'firstName', 'lastName', 'email', 'phone'],
    });
    const body = this.whatsappMessage(input.category, message, user);

    const delivery = this.whatsapp.isConfigured()
      ? await this.whatsapp.send(line.number, body, [
          input.category.replace(/_/g, ' '),
          user ? `${user.firstName} ${user.lastName}`.trim() : 'Customer',
          message,
        ])
      : { sent: false };

    return {
      delivered: delivery.sent,
      line: { id: line.id, label: line.label, number: line.number },
      link: `https://wa.me/${line.number}?text=${encodeURIComponent(body)}`,
    };
  }

  // ── customer facing ────────────────────────────────────────────

  /** Support staff and admins manage tickets; they cannot open customer requests. */
  private async assertNotSupportStaff(userId: string): Promise<void> {
    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: ['id', 'role', 'roles'],
    });
    if (
      user &&
      hasAnyRole(user, [UserRole.SUPPORT, UserRole.ADMIN, UserRole.SUPER_ADMIN])
    ) {
      throw new ForbiddenException(
        'Support staff and admins manage requests from the support desk. They cannot send customer requests.',
      );
    }
  }

  async create(userId: string, input: CreateTicketInput): Promise<TicketThread> {
    await this.assertNotSupportStaff(userId);
    const subject = input.subject.trim();
    const body = input.message.trim();
    if (subject.length < 5) {
      throw new BadRequestException('Subject must be at least 5 characters');
    }
    if (body.length < 10) {
      throw new BadRequestException('Please describe the problem in a little more detail');
    }

    const now = new Date();
    const ticket = await this.ticketRepo.save(
      this.ticketRepo.create({
        ticketNumber: this.reference(),
        userId,
        subject,
        category: SUPPORT_CATEGORIES.includes((input.category ?? '') as never)
          ? (input.category as string)
          : 'OTHER',
        priority: (input.priority as TicketPriority) ?? TicketPriority.MEDIUM,
        status: TicketStatus.OPEN,
        lastMessageAt: now,
      }),
    );

    await this.messageRepo.save(
      this.messageRepo.create({
        ticketId: ticket.id,
        authorId: userId,
        authorRole: 'CUSTOMER' as SupportAuthorRole,
        body,
      }),
    );

    void this.notifyAgents(ticket, subject, body);
    return this.getForUser(userId, ticket.id);
  }

  async listForUser(userId: string, status?: string): Promise<TicketSummary[]> {
    const tickets = await this.ticketRepo.find({
      where: status ? { userId, status: status as TicketStatus } : { userId },
      order: { lastMessageAt: 'DESC' },
      take: 100,
    });
    return this.withCounts(tickets);
  }

  async getForUser(userId: string, id: string): Promise<TicketThread> {
    const ticket = await this.ticketRepo.findOne({ where: { id, userId } });
    if (!ticket) throw new NotFoundException('Support request not found');

    const messages = await this.messageRepo.find({
      where: { ticketId: ticket.id },
      order: { createdAt: 'ASC' },
    });
    return { ticket, messages };
  }

  async replyAsCustomer(userId: string, id: string, message: string): Promise<TicketThread> {
    const ticket = await this.ticketRepo.findOne({ where: { id, userId } });
    if (!ticket) throw new NotFoundException('Support request not found');
    if (ticket.status === TicketStatus.CLOSED) {
      throw new BadRequestException(
        'This request is closed. Start a new request if you still need help.',
      );
    }

    await this.appendMessage(ticket, userId, 'CUSTOMER', message);
    // A customer reply always puts the ball back in our court.
    ticket.status = TicketStatus.OPEN;
    ticket.lastMessageAt = new Date();
    await this.ticketRepo.save(ticket);

    return this.getForUser(userId, id);
  }

  /** Customers can close their own request once they are done with it. */
  async closeAsCustomer(userId: string, id: string): Promise<TicketSummary> {
    const ticket = await this.ticketRepo.findOne({ where: { id, userId } });
    if (!ticket) throw new NotFoundException('Support request not found');

    ticket.status = TicketStatus.CLOSED;
    ticket.closedAt = new Date();
    const saved = await this.ticketRepo.save(ticket);
    return this.summaryOf(saved);
  }

  // ── admin facing ───────────────────────────────────────────────

  async listAll(options: { status?: string; search?: string }): Promise<AdminTicketSummary[]> {
    const base = options.status ? { status: options.status as TicketStatus } : {};
    const search = options.search?.trim();

    const tickets = await this.ticketRepo.find({
      where: search
        ? [
            { ...base, subject: ILike(`%${search}%`) },
            { ...base, ticketNumber: ILike(`%${search}%`) },
          ]
        : base,
      order: { lastMessageAt: 'DESC' },
      take: 100,
    });

    if (!tickets.length) return [];

    const summarized = await this.withCounts(tickets);
    const users = await this.userRepo.find({
      where: { id: In([...new Set(tickets.map((t) => t.userId))]) },
      select: ['id', 'firstName', 'lastName', 'email', 'phone'],
    });
    const byId = new Map(users.map((u) => [u.id, u]));

    return summarized.map((ticket) => {
      const user = byId.get(ticket.userId);
      return {
        ...ticket,
        customerName: user ? `${user.firstName} ${user.lastName}`.trim() : null,
        customerEmail: user?.email ?? null,
        customerPhone: user?.phone ?? null,
      };
    });
  }

  /** Open (not yet picked up) requests, for the admin nav badge. */
  async openCount(): Promise<number> {
    return this.ticketRepo.count({ where: { status: TicketStatus.OPEN } });
  }

  async getForAdmin(id: string): Promise<AdminTicketThread> {
    const ticket = await this.ticketRepo.findOne({ where: { id } });
    if (!ticket) throw new NotFoundException('Support request not found');

    const [messages, user] = await Promise.all([
      this.messageRepo.find({ where: { ticketId: ticket.id }, order: { createdAt: 'ASC' } }),
      this.userRepo.findOne({
        where: { id: ticket.userId },
        select: ['id', 'firstName', 'lastName', 'email', 'phone'],
      }),
    ]);

    return {
      ticket,
      messages,
      customer: user
        ? {
            id: user.id,
            name: `${user.firstName} ${user.lastName}`.trim(),
            email: user.email,
            phone: user.phone,
          }
        : null,
    };
  }

  /** One transaction, with the customer, the provider reply and past retries. */
  async getTransactionDetail(id: string): Promise<SupportTransactionDetail> {
    const tx = await this.transactions.findByIdOrFail(id);
    const [user, records] = await Promise.all([
      this.userRepo.findOne({
        where: { id: tx.userId },
        select: ['id', 'firstName', 'lastName', 'email', 'phone'],
      }),
      this.reconciliation.listRecordsForTransaction(tx.id),
    ]);

    return {
      id: tx.id,
      internalReference: tx.internalReference,
      serviceType: tx.serviceType,
      status: tx.status,
      amount: tx.amount,
      fee: tx.fee,
      discount: tx.discount,
      totalAmount: tx.totalAmount,
      providerId: tx.providerId,
      providerReference: tx.providerReference,
      failureReason: tx.failureReason,
      requestPayload: tx.requestPayload,
      responsePayload: tx.responsePayload,
      metadata: tx.metadata,
      createdAt: tx.createdAt,
      updatedAt: tx.updatedAt,
      completedAt: tx.completedAt,
      customer: user
        ? {
            id: user.id,
            name: `${user.firstName} ${user.lastName}`.trim(),
            email: user.email,
            phone: user.phone,
          }
        : null,
      canReconcile: [
        TransactionStatus.UNKNOWN,
        TransactionStatus.PENDING,
        TransactionStatus.PROCESSING,
      ].includes(tx.status),
      reconciliation: records.map((record) => ({
        id: record.id,
        previousStatus: record.previousStatus,
        providerStatus: record.providerStatus,
        actionTaken: record.actionTaken,
        metadata: record.metadata,
        createdAt: record.createdAt,
      })),
    };
  }

  /**
   * Find a customer without a ticket, by phone, email or username. Read-only:
   * support staff still have no access to the admin user pages.
   */
  async searchCustomers(query: string): Promise<CustomerSearchResult[]> {
    const term = (query ?? '').trim();
    if (term.length < 2) return [];

    const pattern = `%${term}%`;
    const where: Record<string, unknown>[] = [
      { email: ILike(pattern) },
      { username: ILike(pattern) },
    ];

    // A phone may be typed as 0912…, 912…, +234912… or 234912…. Compare digits.
    const digits = this.digits(term);
    if (digits.length >= 4) {
      const local = /^0\d{10}$/.test(digits) ? `234${digits.slice(1)}` : digits;
      where.push({ phone: ILike(`%${local}%`) });
      if (local !== digits) where.push({ phone: ILike(`%${digits}%`) });
    }

    const users = await this.userRepo.find({
      where: where as never,
      select: ['id', 'firstName', 'lastName', 'username', 'email', 'phone', 'status', 'createdAt'],
      order: { createdAt: 'DESC' },
      take: 10,
    });
    if (!users.length) return [];

    const wallets = await Promise.all(users.map((user) => this.wallets.findByUserId(user.id)));

    return users.map((user, index) => ({
      id: user.id,
      name: `${user.firstName} ${user.lastName}`.trim(),
      email: user.email,
      phone: user.phone,
      username: user.username,
      status: user.status,
      joinedAt: user.createdAt,
      walletBalance: wallets[index]?.availableBalance ?? null,
    }));
  }

  /**
   * Customer background for one ticket. Support staff have no access to the
   * admin user and transaction pages, so this gives them what they need here.
   */
  async getCustomerSnapshot(ticketId: string): Promise<CustomerSnapshot> {
    const ticket = await this.ticketRepo.findOne({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundException('Support request not found');

    return this.snapshotForUser(ticket.userId);
  }

  /** The same snapshot, found by customer id instead of a ticket. Read-only. */
  async getCustomerSnapshotByUserId(userId: string): Promise<CustomerSnapshot> {
    const snapshot = await this.snapshotForUser(userId);
    if (!snapshot.customer) throw new NotFoundException('Customer not found');
    return snapshot;
  }

  private async snapshotForUser(userId: string): Promise<CustomerSnapshot> {
    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: ['id', 'firstName', 'lastName', 'email', 'phone', 'status', 'createdAt'],
    });
    if (!user) return { customer: null, stats: null, transactions: [] };

    const [wallet, recent, stats] = await Promise.all([
      this.wallets.findByUserId(user.id),
      this.transactions.findAll({ page: 1, limit: 10, userId: user.id }),
      this.transactions.getUserStats(user.id),
    ]);

    return {
      customer: {
        id: user.id,
        name: `${user.firstName} ${user.lastName}`.trim(),
        email: user.email,
        phone: user.phone,
        status: user.status,
        joinedAt: user.createdAt,
        walletBalance: wallet ? wallet.availableBalance : null,
      },
      stats,
      transactions: recent.transactions.map((tx) => ({
        id: tx.id,
        internalReference: tx.internalReference,
        serviceType: tx.serviceType,
        status: tx.status,
        amount: tx.amount,
        totalAmount: tx.totalAmount,
        createdAt: tx.createdAt,
      })),
    };
  }

  async replyAsAdmin(adminId: string, id: string, message: string): Promise<AdminTicketThread> {
    const ticket = await this.ticketRepo.findOne({ where: { id } });
    if (!ticket) throw new NotFoundException('Support request not found');
    if (ticket.status === TicketStatus.CLOSED) {
      throw new BadRequestException('Reopen the request before replying');
    }

    const body = await this.appendMessage(ticket, adminId, 'SUPPORT', message);
    if (ticket.status === TicketStatus.OPEN) {
      ticket.status = TicketStatus.IN_PROGRESS;
    }
    ticket.lastMessageAt = new Date();
    await this.ticketRepo.save(ticket);

    void this.notifyCustomer(ticket, body);
    return this.getForAdmin(id);
  }

  async updateStatus(id: string, status: string): Promise<TicketSummary> {
    const ticket = await this.ticketRepo.findOne({ where: { id } });
    if (!ticket) throw new NotFoundException('Support request not found');

    ticket.status = status as TicketStatus;
    ticket.closedAt = status === TicketStatus.CLOSED ? new Date() : null;
    const saved = await this.ticketRepo.save(ticket);
    return this.summaryOf(saved);
  }

  // ── internals ──────────────────────────────────────────────────

  private digits(value: string): string {
    return (value ?? '').replace(/[^0-9]/g, '');
  }

  /**
   * wa.me needs the country code, so a local Nigerian number typed as
   * 0912 158 2883 becomes 2349121582883.
   */
  private normalizeNumber(value: string): string {
    const digits = this.digits(value);
    return /^0\d{10}$/.test(digits) ? `234${digits.slice(1)}` : digits;
  }

  /** Configured lines; reads the old single-number setting after an upgrade. */
  private async getLines(): Promise<SupportLine[]> {
    const stored = await this.settings.get<SupportLine[]>(SUPPORT_LINES_KEY);
    if (Array.isArray(stored) && stored.length) {
      return stored.filter((line) => line && typeof line.number === 'string' && line.number);
    }

    const legacy = await this.settings.get<{ whatsappNumber?: string | null }>(SUPPORT_CONTACT_KEY);
    const number = this.normalizeNumber(legacy?.whatsappNumber ?? '');
    return number ? [{ id: 'legacy-line', label: 'Support', number, active: true }] : [];
  }

  /** Least requests today gets the next one, so volume spreads across lines. */
  private async pickLine(lines: SupportLine[]): Promise<SupportLine> {
    const routing = await this.routingState();
    const counts = { ...routing.counts };
    const line = lines.reduce((best, candidate) =>
      (counts[candidate.id] ?? 0) < (counts[best.id] ?? 0) ? candidate : best,
    );

    counts[line.id] = (counts[line.id] ?? 0) + 1;
    await this.settings.set(
      SUPPORT_ROUTING_KEY,
      { day: routing.day, counts },
      'Support WhatsApp routing',
    );
    return line;
  }

  private async routingState(): Promise<{ day: string; counts: Record<string, number> }> {
    const day = new Date().toISOString().slice(0, 10);
    const stored = await this.settings.get<{ day?: string; counts?: Record<string, number> }>(
      SUPPORT_ROUTING_KEY,
    );
    if (stored?.day === day && stored.counts) return { day, counts: stored.counts };
    return { day, counts: {} };
  }

  private whatsappMessage(
    category: string,
    message: string,
    user: { firstName: string; lastName: string; email: string; phone: string } | null,
  ): string {
    const details = [
      user ? `Customer: ${`${user.firstName} ${user.lastName}`.trim()}` : null,
      user?.email ? `Email: ${user.email}` : null,
      user?.phone ? `Phone: ${user.phone}` : null,
    ].filter(Boolean);

    return [
      `New support request (${category.replace(/_/g, ' ')})`,
      '',
      ...details,
      '',
      message.slice(0, 3000),
      '',
      'Sent from the Saurinku Data Support page.',
    ].join('\n');
  }

  /** TKT- + 8 hex characters: short enough to quote, unique in practice. */
  private reference(): string {
    return `TKT-${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  }

  private async appendMessage(
    ticket: SupportTicket,
    authorId: string,
    authorRole: SupportAuthorRole,
    message: string,
  ): Promise<string> {
    const body = message.trim();
    if (!body) throw new BadRequestException('Message cannot be empty');
    if (body.length > 4000) throw new BadRequestException('Message is too long (4000 max)');

    await this.messageRepo.save(
      this.messageRepo.create({ ticketId: ticket.id, authorId, authorRole, body }),
    );
    return body;
  }

  private async summaryOf(ticket: SupportTicket): Promise<TicketSummary> {
    const [summary] = await this.withCounts([ticket]);
    return summary ?? { ...ticket, messageCount: 0 };
  }

  private async withCounts(tickets: SupportTicket[]): Promise<TicketSummary[]> {
    if (!tickets.length) return [];

    const rows = await this.messageRepo
      .createQueryBuilder('m')
      .select('m.ticketId', 'ticketId')
      .addSelect('COUNT(*)', 'count')
      .where('m.ticketId IN (:...ids)', { ids: tickets.map((t) => t.id) })
      .groupBy('m.ticketId')
      .getRawMany<{ ticketId: string; count: string }>();

    const counts = new Map(rows.map((row) => [row.ticketId, Number(row.count)]));
    return tickets.map((ticket) => ({
      ...ticket,
      messageCount: counts.get(ticket.id) ?? 0,
    }));
  }

  /** Alert everyone who can work the inbox; never fail a request over it. */
  private async notifyAgents(
    ticket: SupportTicket,
    subject: string,
    body: string,
  ): Promise<void> {
    try {
      const agents = await this.userRepo.find({
        where: {
          role: In([UserRole.SUPPORT, UserRole.ADMIN, UserRole.SUPER_ADMIN]),
          status: UserStatus.ACTIVE,
        },
        select: ['id'],
      });

      await Promise.all(
        agents.map((agent) =>
          this.notifications
            .create({
              userId: agent.id,
              event: 'SUPPORT_REQUEST',
              title: `New support request ${ticket.ticketNumber}`,
              body: body.length > 140 ? `${subject} — ${body.slice(0, 100)}…` : `${subject} — ${body}`,
              metadata: {
                ticketId: ticket.id,
                ticketNumber: ticket.ticketNumber,
                subject,
              },
            })
            .catch((error: Error) => {
              this.logger.warn(
                `Failed to alert ${agent.id} about ${ticket.ticketNumber}: ${error.message}`,
              );
            }),
        ),
      );
    } catch (error) {
      this.logger.warn(
        `Failed to alert support agents about ${ticket.ticketNumber}: ${
          (error as Error).message
        }`,
      );
    }
  }

  /** Best-effort in-app + push notification; never fail a reply over it. */
  private async notifyCustomer(ticket: SupportTicket, body: string): Promise<void> {
    try {
      await this.notifications.create({
        userId: ticket.userId,
        event: 'SUPPORT_REPLY',
        title: `Support replied to ${ticket.ticketNumber}`,
        body: body.length > 140 ? `${body.slice(0, 137)}…` : body,
        metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber },
      });
    } catch (error) {
      this.logger.warn(
        `Failed to notify ${ticket.userId} about reply on ${ticket.ticketNumber}: ${
          (error as Error).message
        }`,
      );
    }
  }
}
