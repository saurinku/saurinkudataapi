import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from 'typeorm';

/** One recorded change of a user's role, kept for traceability. */
@Entity('role_changes')
@Index(['targetUserId', 'createdAt'])
export class RoleChange {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** The user whose role changed. */
  @Column({ type: 'uuid' })
  targetUserId!: string;

  /** Snapshot of the target's email at the time of the change. */
  @Column({ type: 'varchar', length: 255 })
  targetEmail!: string;

  /** The staff member who made the change. */
  @Column({ type: 'uuid' })
  changedByUserId!: string;

  /** Snapshot of the actor's email at the time of the change. */
  @Column({ type: 'varchar', length: 255 })
  changedByEmail!: string;

  /** Role list before the change, strongest first, e.g. "SUPPORT,FINANCE". */
  @Column({ type: 'varchar', length: 120 })
  previousRole!: string;

  /** Role list after the change, strongest first. */
  @Column({ type: 'varchar', length: 120 })
  newRole!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
