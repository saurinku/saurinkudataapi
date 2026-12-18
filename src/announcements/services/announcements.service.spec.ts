import { AnnouncementsService } from './announcements.service';

type Mock = jest.Mock;

interface Mocks {
  announcementRepo: Record<string, Mock>;
  viewRepo: Record<string, Mock>;
  userRepo: Record<string, Mock>;
  transactionRepo: Record<string, Mock>;
  dataSource: Record<string, Mock>;
}

function buildService(overrides: Partial<Record<keyof Mocks, Partial<Record<string, Mock>>>> = {}) {
  const announcementRepo = {
    create: jest.fn((value: unknown) => value),
    save: jest.fn(async (value: Record<string, unknown>) => ({
      id: 'ann-new',
      createdAt: new Date(),
      updatedAt: new Date(),
      ...value,
    })),
    update: jest.fn(async () => ({ affected: 1 })),
    findOne: jest.fn(async () => null),
    find: jest.fn(async () => []),
    delete: jest.fn(async () => ({ affected: 1 })),
    createQueryBuilder: jest.fn(),
    ...overrides.announcementRepo,
  };

  const viewRepo = {
    createQueryBuilder: jest.fn(() => ({
      insert: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orIgnore: jest.fn().mockReturnThis(),
      orUpdate: jest.fn().mockReturnThis(),
      execute: jest.fn(async () => ({})),
    })),
    find: jest.fn(async () => []),
    delete: jest.fn(async () => ({ affected: 0 })),
    ...overrides.viewRepo,
  };

  const userRepo = {
    findOne: jest.fn(async () => ({ id: 'user-1', createdAt: new Date() })),
    find: jest.fn(async () => []),
    ...overrides.userRepo,
  };

  const transactionRepo = {
    count: jest.fn(async () => 0),
    ...overrides.transactionRepo,
  };

  const dataSource = {
    query: jest.fn(async () => []),
    ...overrides.dataSource,
  };

  const service = new AnnouncementsService(
    announcementRepo as never,
    viewRepo as never,
    userRepo as never,
    transactionRepo as never,
    dataSource as never,
  );

  return { service, announcementRepo, viewRepo, userRepo, transactionRepo, dataSource };
}

function candidateQueryBuilder(rows: Record<string, unknown>[]) {
  const qb = {
    where: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn(),
    getMany: jest.fn(async () => rows),
  };
  qb.where.mockReturnValue(qb);
  qb.andWhere.mockReturnValue(qb);
  qb.orderBy.mockReturnValue(qb);
  qb.limit.mockReturnValue(qb);
  return qb;
}

/** Let fire-and-forget broadcasts settle before assertions finish. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('AnnouncementsService single-active rule', () => {
  it('deactivates every other announcement when a live one is published', async () => {
    const { service, announcementRepo } = buildService();

    await service.create({ title: 'Weekend promo', body: '10% off data' });

    expect(announcementRepo.update).toHaveBeenCalledWith(
      { isActive: true },
      { isActive: false },
    );
    await flush();
  });

  it('leaves other announcements alone when the new one starts in the future', async () => {
    const { service, announcementRepo } = buildService();
    const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    await service.create({ title: 'Next week promo', body: 'Queued', startsAt });

    expect(announcementRepo.update).not.toHaveBeenCalled();
    await flush();
  });

  it('deactivates the others when an existing announcement is switched on', async () => {
    const { service, announcementRepo } = buildService({
      announcementRepo: {
        findOne: jest.fn(async () => ({
          id: 'ann-1',
          title: 'Outage notice',
          body: 'Provider down',
          isActive: false,
          tone: 'OUTAGE',
          audience: 'ALL',
          startsAt: null,
          endsAt: null,
          hideAfterDismiss: false,
        })),
      },
    });

    await service.update('ann-1', { isActive: true });

    expect(announcementRepo.update).toHaveBeenCalledWith(
      { isActive: true },
      { isActive: false },
    );
    expect(announcementRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ isActive: true }),
    );
    await flush();
  });

  it('rejects an end date that is before the start date', async () => {
    const { service } = buildService();

    await expect(
      service.create({
        title: 'Broken window',
        body: 'End before start',
        startsAt: '2026-12-10T10:00:00.000Z',
        endsAt: '2026-12-09T10:00:00.000Z',
      }),
    ).rejects.toThrow('End date must be after the start date');
  });
});

describe('AnnouncementsService audience and dismissal', () => {
  it('skips an announcement the user already closed when it should stay hidden', async () => {
    const rows = [
      {
        id: 'ann-1',
        isActive: true,
        hideAfterDismiss: true,
        audience: 'ALL',
        startsAt: null,
        endsAt: null,
      },
    ];
    const announcementQuery = candidateQueryBuilder(rows);
    const { service, announcementRepo, viewRepo } = buildService({
      announcementRepo: { createQueryBuilder: jest.fn(() => announcementQuery) },
      viewRepo: { find: jest.fn(async () => [{ announcementId: 'ann-1' }]) },
    });

    const result = await service.getActiveForUser('user-1');

    expect(result).toBeNull();
    expect(announcementRepo.createQueryBuilder).toHaveBeenCalled();
    // The "seen" insert must not run for a hidden announcement
    expect(viewRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('shows a live announcement again when dismissal should not stick', async () => {
    const rows = [
      {
        id: 'ann-1',
        isActive: true,
        hideAfterDismiss: false,
        audience: 'ALL',
        startsAt: null,
        endsAt: null,
      },
    ];
    const announcementQuery = candidateQueryBuilder(rows);
    const { service, viewRepo } = buildService({
      announcementRepo: { createQueryBuilder: jest.fn(() => announcementQuery) },
      viewRepo: { find: jest.fn(async () => [{ announcementId: 'ann-1' }]) },
    });

    const result = await service.getActiveForUser('user-1');

    expect(result).toMatchObject({ id: 'ann-1' });
    expect(viewRepo.createQueryBuilder).toHaveBeenCalled();
  });

  it('hides a service-targeted announcement from users who never bought that service', async () => {
    const rows = [
      {
        id: 'ann-data',
        isActive: true,
        hideAfterDismiss: false,
        audience: 'DATA',
        startsAt: null,
        endsAt: null,
      },
    ];
    const announcementQuery = candidateQueryBuilder(rows);
    const { service, transactionRepo } = buildService({
      announcementRepo: { createQueryBuilder: jest.fn(() => announcementQuery) },
      transactionRepo: { count: jest.fn(async () => 0) },
    });

    const result = await service.getActiveForUser('user-1');

    expect(result).toBeNull();
    expect(transactionRepo.count).toHaveBeenCalledWith({
      where: { userId: 'user-1', serviceType: 'DATA' },
    });
  });
});
