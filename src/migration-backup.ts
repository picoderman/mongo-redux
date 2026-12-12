import { randomUUID } from 'node:crypto';
import type { Collection, Document } from 'mongodb';

const writeConcern = { w: 'majority' } as const;
const readPreference = 'primary' as const;

export const backUpCollection = async (
  source: Collection,
  backupName: string,
) => {
  const { db, collectionName } = source;
  if (await db.listCollections({ name: backupName }, { readPreference }).hasNext()) {
    throw new Error(`Migration backup ${backupName} already exists.`);
  }

  const sourceInfo = await db.listCollections(
    { name: collectionName },
    { nameOnly: false, readPreference },
  ).next();
  if (!sourceInfo || sourceInfo.type !== 'collection' || sourceInfo.options?.encryptedFields) {
    throw new Error(`Cannot copy options and indexes for state collection ${collectionName}.`);
  }

  const indexes = await source.listIndexes({ readPreference }).toArray();
  const stagingName = `backup-tmp-${randomUUID()}`;
  const staging = await db.createCollection(stagingName, { ...sourceInfo.options, writeConcern });

  try {
    const batchSize = 100;
    const cursor = source.find({}, {
      batchSize,
      bsonRegExp: true,
      promoteBuffers: false,
      promoteValues: false,
      readPreference,
      useBigInt64: false,
    });
    const insertOptions = {
      writeConcern,
      bypassDocumentValidation: Boolean(sourceInfo.options?.validator),
    };
    let batch: Document[] = [];
    let copiedCount = 0;
    for await (const document of cursor) {
      batch.push(document);
      if (batch.length === batchSize) {
        copiedCount += (await staging.insertMany(batch, insertOptions)).insertedCount;
        batch = [];
      }
    }
    if (batch.length > 0) {
      copiedCount += (await staging.insertMany(batch, insertOptions)).insertedCount;
    }
    if (sourceInfo.options?.capped && await staging.countDocuments({}, { readPreference }) !== copiedCount) {
      throw new Error(`Capped collection backup ${backupName} lost documents during the copy.`);
    }

    const secondaryIndexes = indexes
      .filter((index) => index.name !== (sourceInfo.idIndex?.name ?? '_id_') && !index.clustered)
      .map(({ ns, ...index }) => ({
        ...index,
        // MongoDB omits simple collation from the listed index specification.
        collation: index.collation ?? { locale: 'simple' },
      }));
    if (secondaryIndexes.length > 0) {
      await db.command({ createIndexes: stagingName, indexes: secondaryIndexes, writeConcern });
    }

    // An atomic rename prevents a second source collection from overwriting this backup.
    await staging.rename(backupName, { dropTarget: false, writeConcern });
  } catch (cause) {
    await staging.drop({ writeConcern }).catch(() => undefined);
    throw new Error(`Could not complete migration backup ${backupName}.`, { cause });
  }
};
