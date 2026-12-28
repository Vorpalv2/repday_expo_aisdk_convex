import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  collection,
  doc,
  getDocs,
  increment,
  limit,
  orderBy,
  query,
  writeBatch,
} from 'firebase/firestore';
import { auth, db } from './client';
import {
  decodeBcaReport,
  encodeBcaReport,
  sortBcaReportsNewestFirst,
  type BcaReport,
} from '../../lib/bca';

const MAX_REPORTS = 20;
const cacheKeyFor = (uid: string) => `repday:bcaReports:v1:${uid}`;

export type CachedBcaReports = {
  revision: number;
  reports: BcaReport[];
};

function databaseFor(uid: string) {
  if (!db || auth?.currentUser?.uid !== uid) {
    throw new Error('Sign in to access your BCA reports.');
  }
  return db;
}

export async function readCachedBcaReports(uid: string): Promise<CachedBcaReports | null> {
  if (!uid) return null;
  try {
    const raw = await AsyncStorage.getItem(cacheKeyFor(uid));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { revision?: unknown; reports?: unknown };
    if (typeof parsed?.revision !== 'number' || !Number.isFinite(parsed.revision) || !Array.isArray(parsed?.reports)) {
      return null;
    }
    const reports = parsed.reports.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const id = (item as { id?: unknown }).id;
      if (typeof id !== 'string' || !id) return [];
      const decoded = decodeBcaReport(id, item);
      return decoded ? [decoded] : [];
    });
    return {
      revision: parsed.revision,
      reports: sortBcaReportsNewestFirst(reports),
    };
  } catch {
    return null;
  }
}

export async function writeCachedBcaReports(
  uid: string,
  revision: number,
  reports: BcaReport[],
): Promise<void> {
  if (!uid) return;
  try {
    const payload: CachedBcaReports = {
      revision,
      reports: sortBcaReportsNewestFirst(reports),
    };
    await AsyncStorage.setItem(cacheKeyFor(uid), JSON.stringify(payload));
  } catch {
    // Non-fatal: Firestore remains source of truth.
  }
}

export async function clearCachedBcaReports(uid: string): Promise<void> {
  if (!uid) return;
  try {
    await AsyncStorage.removeItem(cacheKeyFor(uid));
  } catch {
    // Ignore storage cleanup errors.
  }
}

export async function listBcaReports(uid: string): Promise<BcaReport[]> {
  const database = databaseFor(uid);
  const base = collection(database, 'users', uid, 'bcaReports');
  const snapshot = await getDocs(query(base, orderBy('reportDate', 'desc'), limit(MAX_REPORTS)));
  const items = snapshot.docs.flatMap((document) => {
    const decoded = decodeBcaReport(document.id, document.data());
    return decoded ? [decoded] : [];
  });
  return sortBcaReportsNewestFirst(items);
}

export async function saveBcaReport(uid: string, report: BcaReport): Promise<BcaReport> {
  const database = databaseFor(uid);
  const reference = doc(database, 'users', uid, 'bcaReports', report.id);
  const settingsRef = doc(database, 'users', uid, 'settings', 'main');
  const now = Date.now();
  const next: BcaReport = {
    ...report,
    version: 1,
    createdAt: report.createdAt > 0 ? report.createdAt : now,
    updatedAt: Math.max(now, report.createdAt > 0 ? report.createdAt : now),
  };
  const encoded = encodeBcaReport(next);
  if (!decodeBcaReport(next.id, encoded)) {
    throw new Error('Check your BCA metrics — at least a valid weight (20–350 kg) and YYYY-MM-DD date are required.');
  }
  const batch = writeBatch(database);
  batch.set(reference, encoded);
  batch.set(settingsRef, { bcaRevision: increment(1) }, { merge: true });
  await batch.commit();
  return next;
}

export async function deleteBcaReport(uid: string, reportId: string): Promise<void> {
  const database = databaseFor(uid);
  const batch = writeBatch(database);
  batch.delete(doc(database, 'users', uid, 'bcaReports', reportId));
  batch.set(doc(database, 'users', uid, 'settings', 'main'), { bcaRevision: increment(1) }, { merge: true });
  await batch.commit();
}
