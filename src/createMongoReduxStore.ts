import { Tuple } from '@reduxjs/toolkit';
import type { Collection } from 'mongodb';
import type { Action, UnknownAction } from 'redux';

import { runMigrations } from './migrations';
import { initializeMongoState } from './mongo-state';
import {
  assertStateStructure,
  createReduxStore,
  createRemoteStateAction,
  getReducerInitialState,
  getReduxInitialState,
  isRemoteStateAction,
  normalizeReducer,
} from './redux-store';
import { createSynchronizer } from './synchronizer';
import type {
  DefaultEnhancers,
  DefaultMiddlewareTuple,
  Enhancers,
  Middlewares,
  MongoReduxDocument,
  MongoReduxStoreOptions,
  MongoReduxStoreResult,
} from './types';

export async function createMongoReduxStore<
  State = any,
  StoreAction extends Action = UnknownAction,
  MiddlewareTuple extends Tuple<Middlewares<State>> = DefaultMiddlewareTuple<State>,
  EnhancerTuple extends Tuple<Enhancers> = DefaultEnhancers<MiddlewareTuple>,
>(
  options: MongoReduxStoreOptions<State, StoreAction, MiddlewareTuple, EnhancerTuple>,
): Promise<MongoReduxStoreResult<State, StoreAction, EnhancerTuple>> {
  const collection = options.mongo.collection as unknown as Collection<MongoReduxDocument<State>>;
  const { documentId, migrationsPath } = options.mongo;
  const rootReducer = normalizeReducer(options.redux.reducer);
  const mongoState = migrationsPath === undefined
    ? await initializeMongoState(collection, documentId, getReducerInitialState(rootReducer))
    : await runMigrations(options.mongo.collection, documentId, migrationsPath, async () => {
      const initialState = getReduxInitialState(rootReducer);
      const current = await initializeMongoState(collection, documentId, initialState, 'primary');
      assertStateStructure(initialState, current.state);
      return current;
    });
  const { startAtOperationTime, state } = mongoState;
  const synchronizer = createSynchronizer(
    collection,
    documentId,
    isRemoteStateAction,
    options.sync?.onError,
  );
  const store = createReduxStore(
    options.redux,
    rootReducer,
    state,
    synchronizer.middleware,
  );

  await synchronizer.start(startAtOperationTime, (remoteState) => {
    store.dispatch(createRemoteStateAction(remoteState) as unknown as StoreAction);
  });

  return { store, sync: synchronizer.sync };
}
