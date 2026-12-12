import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { MongoServerError, type Collection } from 'mongodb';

import { backUpCollection } from './migration-backup';

const checkpointId = '__mongoReduxMigrations';
const checkpointKind = 'mongo-redux-migrations';
const readOptions = { collation: { locale: 'simple' }, readPreference: 'primary' } as const;
const fileNamePattern = /^(0|[1-9]\d*)-(.+)\.js$/;

type MigrationVersion = { filename: string; hash: string };
type Migration = MigrationVersion & { path: string; timestamp: number };
type MigrationFunction = (collection: Collection) => Promise<void>;
type Checkpoint = {
  _id: typeof checkpointId;
  kind: typeof checkpointKind;
  latest?: MigrationVersion;
  inProgress?: string;
};

const loadMigrations = async (directory: string) => {
  if (directory.length === 0) throw new Error('MongoDB migrations path is empty.');

  const entries = await readdir(directory, { withFileTypes: true });
  const now = Math.floor(Date.now() / 1_000);
  const migrations: Migration[] = [];
  const timestamps = new Set<number>();

  for (const entry of entries) {
    const { name: filename } = entry;
    if (!(entry.isFile() || entry.isSymbolicLink())) continue;
    if (!filename.endsWith('.js')) continue;

    const match = fileNamePattern.exec(filename);
    if (!match) throw new Error(`Invalid migration filename ${filename}. Use <timestamp>-some-name.js.`);

    const timestamp = Number(match[1]);
    if (!Number.isSafeInteger(timestamp) || timestamp > now || timestamps.has(timestamp)) {
      throw new Error(`Invalid, future, or duplicate migration timestamp in ${filename}.`);
    }

    timestamps.add(timestamp);
    const path = resolve(directory, filename);
    const hash = createHash('sha256').update(await readFile(path)).digest('hex');
    migrations.push({ filename, hash, path, timestamp });
  }

  return migrations.sort((left, right) => left.timestamp - right.timestamp);
};

const loadMigration = async ({ filename, hash, path }: Migration): Promise<MigrationFunction> => {
  const url = pathToFileURL(path);
  url.searchParams.set('sha256', hash);
  const { default: migrate } = await import(url.href);
  if (!types.isAsyncFunction(migrate) || types.isGeneratorFunction(migrate)) {
    throw new Error(`Migration ${filename} must default export an async function.`);
  }
  return migrate as MigrationFunction;
};

const getPendingMigrations = (migrations: Migration[], latest: MigrationVersion | undefined) => {
  if (!latest) return migrations;

  const index = migrations.findIndex(({ filename, hash }) => (
    filename === latest.filename && hash === latest.hash
  ));
  if (index === -1) {
    throw new Error(`MongoDB migration checkpoint does not match ${latest.filename}.`);
  }
  return migrations.slice(index + 1);
};

export const runMigrations = async <Result>(
  collection: Collection,
  documentId: string,
  directory: string,
  readState: () => Promise<Result>,
): Promise<Result> => {
  if (documentId === checkpointId) {
    throw new Error(`MongoDB document ID ${checkpointId} is reserved for migrations.`);
  }

  const migrations = await loadMigrations(directory);
  const { db, collectionName } = collection;
  const checkpoints = db.collection<Checkpoint>(collectionName);
  const source = await db.listCollections(
    { name: collectionName },
    { nameOnly: false, readPreference: 'primary' },
  ).next();
  const writeOptions = {
    collation: readOptions.collation,
    writeConcern: { w: 'majority' } as const,
    bypassDocumentValidation: Boolean(source?.options?.validator),
  };
  const runId = randomUUID();
  const checkpointKey = { _id: checkpointId, kind: checkpointKind } as const;
  const heldCheckpoint = { ...checkpointKey, inProgress: runId };

  let checkpoint;
  try {
    checkpoint = await checkpoints.findOneAndUpdate(
      { ...checkpointKey, state: { $exists: false }, inProgress: { $exists: false } },
      { $set: { inProgress: runId } },
      { ...writeOptions, upsert: true, returnDocument: 'after' },
    );
  } catch (cause) {
    if (cause instanceof MongoServerError && cause.code === 11000) {
      throw new Error(
        `Cannot acquire the migration checkpoint for ${collectionName}. The reserved ID is in use or a migration run is active or requires recovery.`,
        { cause },
      );
    }
    throw cause;
  }
  if (!checkpoint) throw new Error(`Cannot acquire the migration checkpoint for ${collectionName}.`);

  const saveVersion = async ({ filename, hash }: MigrationVersion) => {
    const { matchedCount } = await checkpoints.updateOne(
      heldCheckpoint,
      { $set: { latest: { filename, hash } } },
      writeOptions,
    );
    if (matchedCount === 0) {
      throw new Error(`Migration ${filename} lost its checkpoint for ${collectionName}.`);
    }
  };

  let needsRecovery = false;
  try {
    const pending = getPendingMigrations(migrations, checkpoint.latest);
    const latest = migrations.at(-1);
    if (latest && !checkpoint.latest && !await checkpoints.findOne(
      { _id: { $ne: checkpointId } },
      readOptions,
    )) {
      needsRecovery = true;
      const state = await readState();
      await saveVersion(latest);
      needsRecovery = false;
      return state;
    }

    for (const migration of pending) {
      const migrate = await loadMigration(migration);
      const backupName = `backup-${migration.filename.slice(0, -3)}`;
      await backUpCollection(collection, backupName);

      needsRecovery = true;
      try {
        await migrate(collection);
        await saveVersion(migration);
      } catch (cause) {
        throw new Error(
          `Migration ${migration.filename} failed. Recover from ${backupName} before retrying.`,
          { cause },
        );
      }
      needsRecovery = false;
    }

    return await readState();
  } finally {
    if (!needsRecovery) {
      await checkpoints.updateOne(heldCheckpoint, { $unset: { inProgress: '' } }, writeOptions);
    }
  }
};
