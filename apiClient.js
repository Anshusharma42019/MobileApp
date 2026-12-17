import AsyncStorage from '@react-native-async-storage/async-storage';
import axios from 'axios';

export const API_BASE_URL = 'https://xluxtriven.de/api/v1';

const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15000,
});

let isRefreshing = false;
let refreshSubscribers = [];
let onAuthExpiredHandler = null;

export const setOnAuthExpired = (handler) => {
  onAuthExpiredHandler = handler;
};

const notifySubscribers = (newToken) => {
  refreshSubscribers.forEach((cb) => cb(newToken));
  refreshSubscribers = [];
};

api.interceptors.request.use(async (config) => {
  const token = await AsyncStorage.getItem('token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

api.interceptors.response.use(
  (res) => res,
  async (error) => {
    const originalRequest = error.config;
    if (error.response?.status === 401 && originalRequest && !originalRequest._retry) {
      originalRequest._retry = true;

      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          refreshSubscribers.push((newToken) => {
            if (!newToken) {
              reject(error);
              return;
            }
            originalRequest.headers.Authorization = `Bearer ${newToken}`;
            resolve(api(originalRequest));
          });
        });
      }

      isRefreshing = true;
      try {
        const refreshToken = await AsyncStorage.getItem('refreshToken');
        if (!refreshToken) {
          throw new Error('No refresh token available');
        }
        const refreshRes = await axios.post(
          `${API_BASE_URL}/auth/refresh-tokens`,
          { refreshToken },
          { timeout: 15000 }
        );
        const tokens =
          refreshRes.data?.data?.tokens ||
          refreshRes.data?.data ||
          refreshRes.data?.tokens ||
          refreshRes.data;
        const newAccess = tokens?.access?.token;
        const newRefresh = tokens?.refresh?.token;
        if (!newAccess) {
          throw new Error('Invalid refresh response');
        }
        await AsyncStorage.setItem('token', newAccess);
        if (newRefresh) {
          await AsyncStorage.setItem('refreshToken', newRefresh);
        }
        notifySubscribers(newAccess);
        originalRequest.headers.Authorization = `Bearer ${newAccess}`;
        return api(originalRequest);
      } catch (refreshErr) {
        notifySubscribers(null);
        if (refreshErr.response?.status >= 400 && refreshErr.response?.status < 500) {
          await AsyncStorage.multiRemove(['user', 'token', 'refreshToken']);
          if (typeof onAuthExpiredHandler === 'function') {
            onAuthExpiredHandler();
          }
        }
        return Promise.reject(refreshErr);
      } finally {
        isRefreshing = false;
      }
    }
    return Promise.reject(error);
  }
);

export const mapRawCallType = (rawType) => {
  if (rawType === 'INCOMING') return 'incoming';
  if (rawType === 'MISSED') return 'missed';
  if (rawType === 'REJECTED') return 'rejected';
  return 'outgoing';
};

/**
 * Delta-sync device call logs with offline retry queue & SIM slot filtering.
 */
export const syncDeviceCallLogs = async (CallLogModule, options = {}) => {
  const token = await AsyncStorage.getItem('token');
  if (!token) {
    return { status: 'no_token', synced: 0, logs: [] };
  }

  let rawLogs = [];
  if (CallLogModule && typeof CallLogModule.load === 'function') {
    rawLogs = (await CallLogModule.load(500)) || [];
  }

  const officeSimSlot = (await AsyncStorage.getItem('officeSimSlot')) || 'all';
  const lastTsRaw = await AsyncStorage.getItem('lastSyncedCallTs');
  const lastTs = lastTsRaw ? parseInt(lastTsRaw, 10) : 0;

  const queueRaw = await AsyncStorage.getItem('pendingSyncQueue');
  let queued = [];
  try {
    queued = queueRaw ? JSON.parse(queueRaw) : [];
    if (!Array.isArray(queued)) queued = [];
  } catch {
    queued = [];
  }

  const deviceHealth = {
    appVersion: '1.0.3',
    permissionsGranted: options.permissionsGranted !== undefined ? Boolean(options.permissionsGranted) : true,
    pendingQueueCount: queued.length,
    officeSimSlot,
  };

  // Filter local logs by SIM (if selected & available) and delta timestamp (60s overlap)
  const freshPayloads = [];
  let maxSeenTs = lastTs;

  for (const log of rawLogs) {
    const ts = parseInt(log.timestamp || 0, 10);
    if (!ts || !log.phoneNumber) continue;
    if (ts > maxSeenTs) maxSeenTs = ts;

    // Only upload calls newer than last synced watermark (with 60s overlap; backend deduplicates)
    if (lastTs > 0 && ts <= lastTs - 60000) continue;

    const simSlot = log.simSlot !== undefined && log.simSlot !== null ? parseInt(log.simSlot, 10) : 0;
    if (officeSimSlot !== 'all' && log.simSlot !== undefined && String(simSlot) !== officeSimSlot) {
      continue;
    }

    freshPayloads.push({
      phone: log.phoneNumber,
      callType: mapRawCallType(log.type),
      duration: parseInt(log.duration || 0, 10),
      timestamp: new Date(ts).toISOString(),
      simSlot: Number.isNaN(simSlot) ? 0 : simSlot,
    });
  }

  // Merge queued + fresh payloads and deduplicate
  const dedupMap = new Map();
  [...queued, ...freshPayloads].forEach((item) => {
    const key = `${item.phone}|${item.timestamp}|${item.duration}`;
    dedupMap.set(key, item);
  });
  const toSync = Array.from(dedupMap.values());

  if (toSync.length === 0) {
    // Still send lightweight heartbeat so Admin knows the phone is online & syncing
    try {
      await api.post('/call-logs/sync', { logs: [], deviceHealth });
    } catch { }
    return { status: 'no_data', synced: 0, logs: rawLogs };
  }

  // Upload in chunks of 100 to avoid request timeouts
  let totalSynced = 0;
  try {
    for (let i = 0; i < toSync.length; i += 100) {
      const chunk = toSync.slice(i, i + 100);
      const res = await api.post('/call-logs/sync', { logs: chunk, deviceHealth });
      totalSynced += res.data?.data?.synced || 0;
    }

    await AsyncStorage.removeItem('pendingSyncQueue');
    if (maxSeenTs > lastTs) {
      await AsyncStorage.setItem('lastSyncedCallTs', String(maxSeenTs));
    }
    const nowIso = new Date().toISOString();
    await AsyncStorage.setItem('lastSyncTime', nowIso);

    return { status: 'ok', synced: totalSynced, syncedAt: nowIso, logs: rawLogs };
  } catch (err) {
    // Save unsynced items to offline retry queue (cap at 500)
    await AsyncStorage.setItem('pendingSyncQueue', JSON.stringify(toSync.slice(-500)));
    throw err;
  }
};

export default api;
