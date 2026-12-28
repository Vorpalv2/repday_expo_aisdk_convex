import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  setDoc,
} from 'firebase/firestore';
import { auth, db } from './client';
import {
  decodeBcaReport,
  encodeBcaReport,
  sortBcaReportsNewestFirst,
  type BcaReport,
} from '../../lib/bca';

const MAX_REPORTS = 20;

function databaseFor(uid: string) {
  if (!db || auth?.currentUser?.uid !== uid) {
    throw new Error('Sign in to access your BCA reports.');
  }
  return db;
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
  await setDoc(reference, encoded);
  return next;
}

export async function deleteBcaReport(uid: string, reportId: string): Promise<void> {
  const database = databaseFor(uid);
  await deleteDoc(doc(database, 'users', uid, 'bcaReports', reportId));
}
