import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  SafeAreaView,
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  TextInput,
  FlatList,
  PermissionsAndroid,
  Alert,
  ActivityIndicator,
  StatusBar,
  AppState,
  Linking,
  RefreshControl,
  ScrollView,
  Modal,
  Platform,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import api, {
  syncDeviceCallLogs,
  mapRawCallType,
  setOnAuthExpired,
} from './apiClient';
import { registerBackgroundSync } from './backgroundTask';

let CallLog = null;
try {
  CallLog = require('react-native-call-log');
  if (CallLog?.default) CallLog = CallLog.default;
} catch (e) {
  console.log('CallLog module fallback initialized');
}

const COLORS = {
  bg: '#0B1120',
  card: '#131C31',
  cardAlt: '#0F172A',
  border: '#22304A',
  primary: '#14B8A6',
  primaryDark: '#0D9488',
  primarySoft: 'rgba(20, 184, 166, 0.14)',
  amber: '#F59E0B',
  amberSoft: 'rgba(245, 158, 11, 0.14)',
  rose: '#F43F5E',
  roseSoft: 'rgba(244, 63, 94, 0.14)',
  blue: '#3B82F6',
  blueSoft: 'rgba(59, 130, 246, 0.14)',
  text: '#F8FAFC',
  muted: '#94A3B8',
  subtle: '#64748B',
};

const DISPOSITION_CHIPS = [
  'Interested',
  'CNP (Not Picked)',
  'Call Again',
  'Not Interested',
  'Order Confirmed',
];

export default function App() {
  // Auth state
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);

  // Sync & Loading states
  const [syncing, setSyncing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastSyncTime, setLastSyncTime] = useState(null);
  const [syncBanner, setSyncBanner] = useState(null);
  const [pendingQueueCount, setPendingQueueCount] = useState(0);

  // Settings / SIM & Attendance state
  const [officeSimSlot, setOfficeSimSlot] = useState('all'); // 'all' | '0' | '1'
  const [attendance, setAttendance] = useState(null);
  const [attendanceLoading, setAttendanceLoading] = useState(false);

  // Navigation & Filter states
  const [activeTab, setActiveTab] = useState('calls'); // 'calls' | 'missed' | 'tasks' | 'setup'
  const [timeFilter, setTimeFilter] = useState('today'); // 'today' | 'yesterday' | 'week' | 'month' | 'all'
  const [categoryFilter, setCategoryFilter] = useState('all'); // 'all' | 'connected' | 'cnp' | 'missed'
  const [searchQuery, setSearchQuery] = useState('');

  // Data states
  const [crmLogs, setCrmLogs] = useState([]);
  const [localLogs, setLocalLogs] = useState([]);
  const [dailyTasks, setDailyTasks] = useState([]);
  const [stats, setStats] = useState({
    dialedCalls: 0,
    connectedCalls: 0,
    cnpCalls: 0,
    missedCalls: 0,
    pendingMissedCalls: 0,
    resolvedMissedCalls: 0,
    totalTalkTime: 0,
    avgDuration: 0,
  });
  const [targetStats, setTargetStats] = useState({ todayTarget: 0, achieved: 0 });

  // Bottom-sheet modals
  const [postCallModal, setPostCallModal] = useState(null);
  const [postCallDisposition, setPostCallDisposition] = useState('');
  const [postCallNote, setPostCallNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [reminderChoice, setReminderChoice] = useState(null);

  const [historyModal, setHistoryModal] = useState(null);
  const [addLeadModal, setAddLeadModal] = useState(null);
  const [savingLead, setSavingLead] = useState(false);

  const appState = useRef(AppState.currentState);
  const timeFilterRef = useRef(timeFilter);
  const lastDialedRef = useRef(null);
  const permissionsOkRef = useRef(true);

  useEffect(() => {
    timeFilterRef.current = timeFilter;
  }, [timeFilter]);

  useEffect(() => {
    setOnAuthExpired(() => {
      setUser(null);
      setToken(null);
      setCrmLogs([]);
      setLocalLogs([]);
      setDailyTasks([]);
      Alert.alert('Session Expired', 'Please log in again to continue syncing calls.');
    });
    checkSavedSession();
  }, []);

  useEffect(() => {
    if (token && user) {
      requestCallPermissions();
      registerBackgroundSync();
      syncAndRefreshAll();

      const interval = setInterval(() => {
        syncCallsWithServer();
        checkDueReminders();
      }, 20 * 60 * 1000);

      const reminderInterval = setInterval(() => {
        checkDueReminders();
      }, 60 * 1000);

      const subscription = AppState.addEventListener('change', async (nextAppState) => {
        if (appState.current.match(/inactive|background/) && nextAppState === 'active') {
          await syncCallsWithServer();
          checkDueReminders();

          if (lastDialedRef.current && Date.now() - lastDialedRef.current.timestamp < 30 * 60 * 1000) {
            const dialed = lastDialedRef.current;
            lastDialedRef.current = null;
            setPostCallDisposition('');
            setPostCallNote('');
            setReminderChoice(null);
            setPostCallModal(dialed);
          }
        }
        appState.current = nextAppState;
      });

      return () => {
        clearInterval(interval);
        clearInterval(reminderInterval);
        subscription.remove();
      };
    }
  }, [token, user?._id]);

  useEffect(() => {
    if (token && user) {
      fetchServerData(timeFilter);
    }
  }, [timeFilter]);

  const checkSavedSession = async () => {
    try {
      const [savedUser, savedToken, savedSync, savedSim, savedQueue] = await Promise.all([
        AsyncStorage.getItem('user'),
        AsyncStorage.getItem('token'),
        AsyncStorage.getItem('lastSyncTime'),
        AsyncStorage.getItem('officeSimSlot'),
        AsyncStorage.getItem('pendingSyncQueue'),
      ]);
      if (savedSync) setLastSyncTime(savedSync);
      if (savedSim) setOfficeSimSlot(savedSim);
      if (savedQueue) {
        try {
          const parsed = JSON.parse(savedQueue);
          if (Array.isArray(parsed)) setPendingQueueCount(parsed.length);
        } catch {}
      }
      if (savedUser && savedToken) {
        setUser(JSON.parse(savedUser));
        setToken(savedToken);
      }
    } catch (e) {
      console.log('Error reading storage', e);
    }
  };

  const requestCallPermissions = async () => {
    try {
      const granted = await PermissionsAndroid.requestMultiple([
        PermissionsAndroid.PERMISSIONS.READ_CALL_LOG,
        PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE,
      ]);
      if (
        granted['android.permission.READ_CALL_LOG'] === PermissionsAndroid.RESULTS.GRANTED &&
        granted['android.permission.READ_PHONE_STATE'] === PermissionsAndroid.RESULTS.GRANTED
      ) {
        permissionsOkRef.current = true;
      } else {
        permissionsOkRef.current = false;
        Alert.alert(
          'Permissions Required',
          'Triven Calling requires Call Log permissions to automatically track staff calls.'
        );
      }
    } catch (err) {
      console.warn(err);
    }
  };

  const openBatterySettings = async () => {
    try {
      if (Platform.OS === 'android') {
        await Linking.sendIntent('android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS');
      } else {
        await Linking.openSettings();
      }
    } catch {
      Linking.openSettings().catch(() => {});
    }
  };

  const handleSelectSimSlot = async (slot) => {
    setOfficeSimSlot(slot);
    await AsyncStorage.setItem('officeSimSlot', slot);
    showToast(slot === 'all' ? 'Tracking All SIMs' : `Tracking SIM ${parseInt(slot, 10) + 1} Only`);
  };

  const showToast = (msg) => {
    setSyncBanner(msg);
    setTimeout(() => setSyncBanner(null), 3500);
  };

  const handleLogin = async () => {
    if (!email || !password) {
      Alert.alert('Required', 'Please enter email or phone and password');
      return;
    }
    setLoginLoading(true);
    try {
      const cleanInput = email.trim();
      const isPhone = /^\+?[\d\s-]{7,15}$/.test(cleanInput);
      const payload = {
        password,
        ...(isPhone ? { phone: cleanInput } : { email: cleanInput }),
      };
      const res = await api.post('/auth/login', payload);
      const { user: userData, tokens } = res.data.data;
      await AsyncStorage.setItem('user', JSON.stringify(userData));
      await AsyncStorage.setItem('token', tokens.access.token);
      if (tokens.refresh?.token) {
        await AsyncStorage.setItem('refreshToken', tokens.refresh.token);
      }
      setUser(userData);
      setToken(tokens.access.token);
    } catch (err) {
      Alert.alert('Login Failed', err.response?.data?.message || err.message);
    } finally {
      setLoginLoading(false);
    }
  };

  const handleLogout = () => {
    Alert.alert('Logout', 'Are you sure you want to log out of Triven Calling?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Logout',
        style: 'destructive',
        onPress: async () => {
          await AsyncStorage.clear();
          setUser(null);
          setToken(null);
          setCrmLogs([]);
          setLocalLogs([]);
          setDailyTasks([]);
          setAttendance(null);
          setPendingQueueCount(0);
        },
      },
    ]);
  };

  const computeDateRange = (filter) => {
    const now = new Date();
    let startDate = null;
    let endDate = null;

    if (filter === 'today') {
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).toISOString();
      endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).toISOString();
    } else if (filter === 'yesterday') {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      startDate = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 0, 0, 0, 0).toISOString();
      endDate = new Date(y.getFullYear(), y.getMonth(), y.getDate(), 23, 59, 59, 999).toISOString();
    } else if (filter === 'week') {
      const w = new Date(now);
      w.setDate(w.getDate() - 7);
      w.setHours(0, 0, 0, 0);
      startDate = w.toISOString();
      endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).toISOString();
    } else if (filter === 'month') {
      startDate = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).toISOString();
      endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).toISOString();
    }

    return { startDate, endDate };
  };

  const fetchServerData = async (activeFilter = timeFilterRef.current) => {
    if (!token || !user) return;
    try {
      const { startDate, endDate } = computeDateRange(activeFilter);

      const statsReq = api.get('/call-logs/stats', {
        params: {
          staffId: user._id,
          startDate: startDate || undefined,
          endDate: endDate || undefined,
        },
      });

      const logsReq = api.get('/call-logs', {
        params: {
          staffId: user._id,
          limit: 200,
          startDate: startDate || undefined,
          endDate: endDate || undefined,
        },
      });

      const attendanceReq = api.get('/attendance/today').catch(() => null);
      const tasksReq = api.get('/tasks/daily').catch(() => null);
      const targetReq = api.get('/dashboard/staff-stats').catch(() => null);

      const [statsRes, logsRes, attRes, tasksRes, targetRes] = await Promise.all([
        statsReq,
        logsReq,
        attendanceReq,
        tasksReq,
        targetReq,
      ]);

      if (statsRes.data?.data?.summary) {
        const s = statsRes.data.data.summary;
        const dialed =
          s.dialedCalls !== undefined
            ? s.dialedCalls
            : (s.connectedCalls || 0) + (s.cnpCalls || 0);
        const avg = s.connectedCalls > 0 ? Math.round((s.totalTalkTime || 0) / s.connectedCalls) : 0;
        setStats({
          dialedCalls: dialed,
          totalDialAttempts: s.totalDialAttempts || dialed,
          connectedCalls: s.connectedCalls || 0,
          cnpCalls: s.cnpCalls || 0,
          totalCnpAttempts: s.totalCnpAttempts || s.cnpCalls || 0,
          missedCalls: s.missedCalls || 0,
          pendingMissedCalls: s.pendingMissedCalls || 0,
          resolvedMissedCalls: s.resolvedMissedCalls || 0,
          totalTalkTime: s.totalTalkTime || 0,
          avgDuration: avg,
        });
      }

      if (logsRes.data?.data?.logs) {
        setCrmLogs(logsRes.data.data.logs);
        reconcileRemindersWithCalls(logsRes.data.data.logs, localLogs);
      }

      if (attRes?.data?.data) {
        setAttendance(attRes.data.data);
      }

      const rawTasks = tasksRes?.data?.data?.tasks || tasksRes?.data?.data || [];
      if (Array.isArray(rawTasks)) {
        setDailyTasks(rawTasks);
      }

      if (targetRes?.data?.data) {
        const td = targetRes.data.data;
        setTargetStats({
          todayTarget: Number(td.todayTarget || 0),
          achieved: Number(td.verifiedCount ?? td.todayVerifications ?? 0),
        });
      }
    } catch (err) {
      console.log('[MobileApp] Error fetching server data:', err.message);
    }
  };

  const syncCallsWithServer = async () => {
    if (!token) return;
    setSyncing(true);
    try {
      const result = await syncDeviceCallLogs(CallLog, {
        permissionsGranted: permissionsOkRef.current,
      });
      if (result.logs) setLocalLogs(result.logs);
      setPendingQueueCount(0);

      if (result.status === 'ok') {
        setLastSyncTime(result.syncedAt);
        showToast(`Synced ${result.synced} calls at ${formatSyncTime(result.syncedAt)}`);
      }
      await fetchServerData(timeFilterRef.current);
    } catch (e) {
      console.log('Sync error:', e.message);
      const qRaw = await AsyncStorage.getItem('pendingSyncQueue');
      try {
        const parsed = qRaw ? JSON.parse(qRaw) : [];
        if (Array.isArray(parsed)) setPendingQueueCount(parsed.length);
      } catch {}
      showToast(`Sync queued offline: ${e.message}`);
    } finally {
      setSyncing(false);
    }
  };

  const syncAndRefreshAll = async () => {
    setRefreshing(true);
    await syncCallsWithServer();
    await fetchServerData(timeFilterRef.current);
    setRefreshing(false);
  };

  const handleToggleAttendance = async () => {
    setAttendanceLoading(true);
    try {
      const checkedInNow = Boolean(attendance?.checkIn && !attendance?.checkOut);
      const endpoint = checkedInNow ? '/attendance/check-out' : '/attendance/check-in';
      const res = await api.post(endpoint, {});
      if (res.data?.data) {
        setAttendance(res.data.data);
      } else {
        await fetchServerData(timeFilterRef.current);
      }
      showToast(checkedInNow ? 'Clocked Out for Today' : 'Clocked In for Today');
    } catch (err) {
      Alert.alert('Attendance', err.response?.data?.message || err.message);
    } finally {
      setAttendanceLoading(false);
    }
  };

  const handleResolveMissed = async (logId) => {
    if (!logId) return;
    try {
      await api.patch(`/call-logs/missed/${logId}/resolve`);
      showToast('Missed call resolved');
      await fetchServerData(timeFilterRef.current);
    } catch (err) {
      Alert.alert('Resolve Failed', err.response?.data?.message || err.message);
    }
  };

  // Remove reminders only once an actual callback to that phone is detected
  const reconcileRemindersWithCalls = async (serverLogs = [], deviceLogs = []) => {
    try {
      const raw = await AsyncStorage.getItem('callReminders');
      if (!raw) return;
      const list = JSON.parse(raw);
      if (!Array.isArray(list) || list.length === 0) return;

      const allCalls = [
        ...serverLogs.map((l) => ({
          phone: String(l.phoneNumber || '').replace(/\D/g, '').slice(-10),
          ts: new Date(l.timestamp).getTime(),
          isCallback: l.callType === 'outgoing' || (l.callType === 'incoming' && l.duration > 0),
        })),
        ...deviceLogs.map((l) => ({
          phone: String(l.phoneNumber || '').replace(/\D/g, '').slice(-10),
          ts: parseInt(l.timestamp || 0, 10),
          isCallback: l.type === 'OUTGOING' || (l.type === 'INCOMING' && parseInt(l.duration || 0, 10) > 0),
        })),
      ];

      const remaining = list.filter((r) => {
        const cleanTarget = String(r.phoneNumber || '').replace(/\D/g, '').slice(-10);
        const createdAt = r.createdAt || 0;
        const calledBack = allCalls.some(
          (c) => c.isCallback && c.phone === cleanTarget && c.ts > createdAt
        );
        return !calledBack;
      });

      if (remaining.length !== list.length) {
        await AsyncStorage.setItem('callReminders', JSON.stringify(remaining));
      }
    } catch {}
  };

  const checkDueReminders = async () => {
    try {
      const raw = await AsyncStorage.getItem('callReminders');
      if (!raw) return;
      const list = JSON.parse(raw);
      if (!Array.isArray(list) || list.length === 0) return;

      const now = Date.now();
      const due = list.filter((r) => r.dueAt <= now);
      if (due.length > 0) {
        const first = due[0];
        // Snooze by 10 minutes instead of deleting — only clears when callback is detected
        const updated = list.map((r) =>
          r.phoneNumber === first.phoneNumber && r.dueAt === first.dueAt
            ? { ...r, dueAt: now + 10 * 60 * 1000 }
            : r
        );
        await AsyncStorage.setItem('callReminders', JSON.stringify(updated));
        Alert.alert(
          'Callback Reminder',
          `Time to call ${first.leadName || 'Customer'} (${first.phoneNumber})${
            first.note ? `\nNote: ${first.note}` : ''
          }`,
          [
            { text: 'Snooze 10m', style: 'cancel' },
            { text: 'Call Now', onPress: () => handleDial(first.phoneNumber, first.leadName) },
          ]
        );
      }
    } catch {}
  };

  const scheduleCallReminder = async (phoneNumber, leadName, choice, note) => {
    if (!choice) return;
    const createdAt = Date.now();
    let dueAt = createdAt + 15 * 60 * 1000;
    if (choice === '1h') dueAt = createdAt + 60 * 60 * 1000;
    if (choice === 'tomorrow') {
      const d = new Date();
      d.setDate(d.getDate() + 1);
      d.setHours(10, 0, 0, 0);
      dueAt = d.getTime();
    }

    try {
      const raw = await AsyncStorage.getItem('callReminders');
      const list = raw ? JSON.parse(raw) : [];
      list.push({ phoneNumber, leadName, dueAt, createdAt, note });
      await AsyncStorage.setItem('callReminders', JSON.stringify(list));

      try {
        const Notifications = require('expo-notifications');
        if (Notifications?.scheduleNotificationAsync) {
          await Notifications.scheduleNotificationAsync({
            content: {
              title: `Callback: ${leadName || phoneNumber}`,
              body: note || `Reminder to call ${phoneNumber}`,
            },
            trigger: { seconds: Math.max(5, Math.round((dueAt - Date.now()) / 1000)) },
          });
        }
      } catch {}
    } catch {}
  };

  const openCustomerHistory = async (phoneNumber, leadName) => {
    if (!phoneNumber) return;
    setHistoryModal({ phoneNumber, leadName: leadName || 'Customer', loading: true, logs: [] });
    try {
      const clean = String(phoneNumber).replace(/\D/g, '').slice(-10) || phoneNumber;
      const res = await api.get(`/call-logs/lead/${clean}`);
      const logs = res.data?.data || [];
      setHistoryModal({
        phoneNumber,
        leadName: leadName || logs[0]?.leadName || 'Customer',
        loading: false,
        logs: Array.isArray(logs) ? logs : [],
      });
    } catch {
      setHistoryModal((prev) => (prev ? { ...prev, loading: false } : null));
    }
  };

  const handleOpenAddLead = (phoneNumber) => {
    setAddLeadModal({
      phone: String(phoneNumber || '').replace(/\D/g, '').slice(-10) || phoneNumber,
      name: '',
      department: user?.departments?.[0] || 'migraine',
      note: '',
    });
  };

  const handleSaveNewLead = async () => {
    if (!addLeadModal?.name?.trim() || !addLeadModal?.phone?.trim()) {
      Alert.alert('Required', 'Please enter customer name and phone.');
      return;
    }
    setSavingLead(true);
    try {
      await api.post('/leads', {
        name: addLeadModal.name.trim(),
        phone: addLeadModal.phone.trim(),
        department: addLeadModal.department || 'migraine',
        source: 'cold_call',
        note: addLeadModal.note?.trim() || undefined,
      });
      setAddLeadModal(null);
      showToast('New Lead added to CRM');
      await fetchServerData(timeFilterRef.current);
    } catch (err) {
      Alert.alert('Add Lead Failed', err.response?.data?.message || err.message);
    } finally {
      setSavingLead(false);
    }
  };

  const handleSavePostCallNote = async () => {
    if (!postCallModal) return;
    const combinedNote = [postCallDisposition, postCallNote.trim()].filter(Boolean).join(' — ');

    if (reminderChoice) {
      await scheduleCallReminder(
        postCallModal.phoneNumber,
        postCallModal.leadName,
        reminderChoice,
        combinedNote
      );
    }

    if (!combinedNote) {
      setPostCallModal(null);
      return;
    }

    setSavingNote(true);
    try {
      const cleanDialed = String(postCallModal.phoneNumber || '').replace(/\D/g, '').slice(-10);
      let matchedLog = crmLogs.find(
        (l) => String(l.phoneNumber || '').replace(/\D/g, '').slice(-10) === cleanDialed
      );
      if (!matchedLog?._id) {
        const latestRes = await api.get('/call-logs', {
          params: { staffId: user._id, limit: 10 },
        });
        const latestLogs = latestRes.data?.data?.logs || [];
        matchedLog = latestLogs.find(
          (l) => String(l.phoneNumber || '').replace(/\D/g, '').slice(-10) === cleanDialed
        );
      }
      if (matchedLog?._id) {
        await api.patch(`/call-logs/${matchedLog._id}/notes`, { notes: combinedNote });
        showToast(reminderChoice ? 'Note saved & reminder set' : 'Call note saved to CRM');
        await fetchServerData(timeFilterRef.current);
      } else if (reminderChoice) {
        showToast('Callback reminder set');
      }
      setPostCallModal(null);
    } catch (err) {
      Alert.alert('Note Error', err.response?.data?.message || err.message);
    } finally {
      setSavingNote(false);
    }
  };

  const formatSyncTime = (val) => {
    if (!val) return 'Syncing...';
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return String(val);
  };

  const fmtDuration = (sec = 0) => {
    if (!sec || sec <= 0) return '0s';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  };

  const handleDial = (phoneNumber, leadName = 'Customer') => {
    if (!phoneNumber) return;
    const clean = String(phoneNumber).replace(/\s+/g, '');
    lastDialedRef.current = { phoneNumber: clean, leadName, timestamp: Date.now() };
    Linking.openURL(`tel:${clean}`).catch((err) => {
      lastDialedRef.current = null;
      Alert.alert('Unable to Dial', 'Could not open phone dialer: ' + err.message);
    });
  };

  const handleWhatsApp = (phoneNumber) => {
    if (!phoneNumber) return;
    const digits = String(phoneNumber).replace(/\D/g, '');
    const waNumber = digits.length === 10 ? `91${digits}` : digits;
    Linking.openURL(`https://wa.me/${waNumber}`).catch((err) => {
      Alert.alert('WhatsApp Error', err.message);
    });
  };

  // Call feeds
  const baseCalls = useMemo(() => {
    return crmLogs.length > 0
      ? [...crmLogs]
      : localLogs.map((l) => {
          const callType = mapRawCallType(l.type);
          return {
            _id: l.timestamp,
            phoneNumber: l.phoneNumber,
            leadName: 'Customer',
            callType,
            duration: parseInt(l.duration || 0, 10),
            timestamp: new Date(parseInt(l.timestamp, 10)).toISOString(),
            status: callType === 'missed' ? 'missed_pending' : 'processed',
          };
        });
  }, [crmLogs, localLogs]);

  const displayedCalls = useMemo(() => {
    let list = [...baseCalls];

    if (categoryFilter === 'connected') {
      list = list.filter((c) => c.callType === 'outgoing' && c.duration > 0);
    } else if (categoryFilter === 'cnp') {
      list = list.filter((c) => c.callType === 'outgoing' && c.duration === 0);
    } else if (categoryFilter === 'missed') {
      list = list.filter((c) => c.callType === 'missed');
    }

    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      list = list.filter(
        (c) =>
          (c.phoneNumber && c.phoneNumber.includes(q)) ||
          (c.leadName && c.leadName.toLowerCase().includes(q))
      );
    }

    if (categoryFilter === 'missed') {
      const groups = {};
      list.forEach((item) => {
        const phone = item.phoneNumber;
        if (!groups[phone]) {
          groups[phone] = { ...item, missedCount: 1 };
        } else {
          groups[phone].missedCount += 1;
        }
      });
      list = Object.values(groups);
    } else if (categoryFilter === 'cnp') {
      const groups = {};
      list.forEach((item) => {
        const phone = item.phoneNumber;
        if (!groups[phone]) {
          groups[phone] = {
            ...item,
            attemptCount: 1,
            latestTimestamp: item.timestamp,
            earliestTimestamp: item.timestamp,
          };
        } else {
          groups[phone].attemptCount += 1;
          if (new Date(item.timestamp).getTime() > new Date(groups[phone].latestTimestamp).getTime()) {
            groups[phone].latestTimestamp = item.timestamp;
            groups[phone].timestamp = item.timestamp;
            groups[phone]._id = item._id;
          }
          if (new Date(item.timestamp).getTime() < new Date(groups[phone].earliestTimestamp).getTime()) {
            groups[phone].earliestTimestamp = item.timestamp;
          }
        }
      });
      list = Object.values(groups).sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
    } else if (categoryFilter === 'all') {
      const cnpGroups = {};
      const rest = [];
      list.forEach((item) => {
        const isCNP = item.callType === 'outgoing' && item.duration === 0;
        if (!isCNP) {
          rest.push(item);
        } else {
          const phone = item.phoneNumber;
          if (!cnpGroups[phone]) {
            cnpGroups[phone] = {
              ...item,
              attemptCount: 1,
              latestTimestamp: item.timestamp,
              earliestTimestamp: item.timestamp,
            };
          } else {
            cnpGroups[phone].attemptCount += 1;
            if (new Date(item.timestamp).getTime() > new Date(cnpGroups[phone].latestTimestamp).getTime()) {
              cnpGroups[phone].latestTimestamp = item.timestamp;
              cnpGroups[phone].timestamp = item.timestamp;
              cnpGroups[phone]._id = item._id;
            }
            if (new Date(item.timestamp).getTime() < new Date(cnpGroups[phone].earliestTimestamp).getTime()) {
              cnpGroups[phone].earliestTimestamp = item.timestamp;
            }
          }
        }
      });
      list = [...rest, ...Object.values(cnpGroups)].sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
    }

    return list;
  }, [baseCalls, categoryFilter, searchQuery]);

  const pendingMissedFeed = useMemo(() => {
    const groups = {};
    baseCalls
      .filter((c) => c.callType === 'missed' && c.status === 'missed_pending')
      .forEach((item) => {
        const phone = item.phoneNumber;
        if (!groups[phone]) {
          groups[phone] = { ...item, missedCount: 1 };
        } else {
          groups[phone].missedCount += 1;
        }
      });
    return Object.values(groups).sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
  }, [baseCalls]);

  const filteredTasks = useMemo(() => {
    if (!searchQuery.trim()) return dailyTasks;
    const q = searchQuery.trim().toLowerCase();
    return dailyTasks.filter(
      (t) =>
        (t.name && t.name.toLowerCase().includes(q)) ||
        (t.phone && t.phone.includes(q)) ||
        (t.lead?.name && t.lead.name.toLowerCase().includes(q)) ||
        (t.lead?.phone && t.lead.phone.includes(q))
    );
  }, [dailyTasks, searchQuery]);

  const connectRate =
    stats.dialedCalls > 0 ? Math.round((stats.connectedCalls / stats.dialedCalls) * 100) : 0;
  const targetPct =
    targetStats.todayTarget > 0
      ? Math.min(100, Math.round((targetStats.achieved / targetStats.todayTarget) * 100))
      : 0;

  // -------------------------------------------------------------
  // LOGIN SCREEN
  // -------------------------------------------------------------
  if (!user) {
    return (
      <SafeAreaView style={styles.loginContainer}>
        <StatusBar barStyle="light-content" backgroundColor={COLORS.bg} />
        <View style={styles.loginBox}>
          <View style={styles.brandMark}>
            <Text style={styles.brandMarkText}>T</Text>
          </View>
          <Text style={styles.brandTitle}>TRIVEN CALLING</Text>
          <Text style={styles.brandSubtitle}>Enterprise Telecalling & CRM Sync</Text>

          <View style={styles.inputGroup}>
            <Text style={styles.inputLabel}>Employee Email or Phone</Text>
            <TextInput
              placeholder="satyendra@triven.com or 7309523829"
              placeholderTextColor={COLORS.subtle}
              value={email}
              onChangeText={setEmail}
              style={styles.input}
              autoCapitalize="none"
              keyboardType="email-address"
            />
          </View>

          <View style={styles.inputGroup}>
            <Text style={styles.inputLabel}>CRM Password</Text>
            <TextInput
              placeholder="Enter password"
              placeholderTextColor={COLORS.subtle}
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              style={styles.input}
            />
          </View>

          <TouchableOpacity
            style={styles.loginBtn}
            onPress={handleLogin}
            disabled={loginLoading}
            activeOpacity={0.85}
          >
            {loginLoading ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.loginBtnText}>Sign In to Desk</Text>
            )}
          </TouchableOpacity>

          <Text style={styles.loginFooter}>
            Triven Ayurveda Internal Telecalling Tracker
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  const isCheckedIn = Boolean(attendance?.checkIn && !attendance?.checkOut);
  const isCheckedOut = Boolean(attendance?.checkIn && attendance?.checkOut);
  const pendingMissedBadgeCount = stats.pendingMissedCalls || pendingMissedFeed.length || 0;

  // -------------------------------------------------------------
  // MAIN TELECALLING DESK
  // -------------------------------------------------------------
  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor={COLORS.bg} />

      {/* CLEAN TOP BAR */}
      <View style={styles.topBar}>
        <View style={styles.topLeft}>
          <View style={styles.avatarCircle}>
            <Text style={styles.avatarText}>{user.name?.[0]?.toUpperCase() || 'E'}</Text>
          </View>
          <View style={{ flex: 1 }}>
            <View style={styles.nameRow}>
              <Text style={styles.userName} numberOfLines={1}>
                {user.name}
              </Text>
              <View style={styles.livePill}>
                <View style={styles.liveDot} />
                <Text style={styles.livePillText}>{formatSyncTime(lastSyncTime)}</Text>
              </View>
            </View>
            <Text style={styles.userSub} numberOfLines={1}>
              {user.role?.toUpperCase()} • {user.departments?.join(', ') || 'Sales'}
              {pendingQueueCount > 0 ? ` • ${pendingQueueCount} Queued` : ''}
            </Text>
          </View>
        </View>

        <View style={styles.topActions}>
          <TouchableOpacity
            style={[
              styles.clockBtn,
              isCheckedIn ? styles.clockBtnOut : isCheckedOut ? styles.clockBtnDone : styles.clockBtnIn,
            ]}
            onPress={handleToggleAttendance}
            disabled={attendanceLoading || isCheckedOut}
          >
            <Text style={styles.clockBtnText}>
              {attendanceLoading
                ? '...'
                : isCheckedOut
                ? 'Done'
                : isCheckedIn
                ? 'Clock Out'
                : 'Clock In'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.syncIconBtn}
            onPress={syncCallsWithServer}
            disabled={syncing}
          >
            {syncing ? (
              <ActivityIndicator size="small" color={COLORS.primary} />
            ) : (
              <Text style={styles.syncIconText}>Sync</Text>
            )}
          </TouchableOpacity>
        </View>
      </View>

      {/* TOAST BANNER */}
      {syncBanner && (
        <View style={styles.toastBanner}>
          <Text style={styles.toastText}>{syncBanner}</Text>
        </View>
      )}

      {/* TAB 1: CALLS OVERVIEW */}
      {activeTab === 'calls' && (
        <FlatList
          data={displayedCalls}
          keyExtractor={(item, index) => String(item._id || item.timestamp || index)}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={syncAndRefreshAll}
              tintColor={COLORS.primary}
              colors={[COLORS.primary]}
            />
          }
          contentContainerStyle={styles.listContent}
          ListHeaderComponent={
            <View style={styles.headerStack}>
              {/* TIME PILLS */}
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.timeFilterScroll}
              >
                {[
                  { id: 'today', label: 'Today' },
                  { id: 'yesterday', label: 'Yesterday' },
                  { id: 'week', label: '7 Days' },
                  { id: 'month', label: 'Month' },
                  { id: 'all', label: 'All Time' },
                ].map((f) => {
                  const active = timeFilter === f.id;
                  return (
                    <TouchableOpacity
                      key={f.id}
                      onPress={() => setTimeFilter(f.id)}
                      style={[styles.timeChip, active && styles.timeChipActive]}
                    >
                      <Text style={[styles.timeChipText, active && styles.timeChipTextActive]}>
                        {f.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>

              {/* HERO KPI & TARGET CARD */}
              <View style={styles.heroCard}>
                {targetStats.todayTarget > 0 && (
                  <View style={styles.targetSection}>
                    <View style={styles.targetRow}>
                      <Text style={styles.targetLabel}>Daily Target</Text>
                      <Text style={styles.targetValue}>
                        {targetStats.achieved} / {targetStats.todayTarget} Verified ({targetPct}%)
                      </Text>
                    </View>
                    <View style={styles.progressTrack}>
                      <View style={[styles.progressFill, { width: `${targetPct}%` }]} />
                    </View>
                  </View>
                )}

                <View style={styles.kpiGrid}>
                  <View style={styles.kpiBox}>
                    <Text style={styles.kpiLabel}>Dialed</Text>
                    <Text style={styles.kpiVal}>{stats.dialedCalls}</Text>
                  </View>
                  <View style={styles.kpiBox}>
                    <Text style={styles.kpiLabel}>Connected</Text>
                    <Text style={[styles.kpiVal, { color: COLORS.primary }]}>
                      {stats.connectedCalls}{' '}
                      <Text style={styles.kpiPct}>({connectRate}%)</Text>
                    </Text>
                  </View>
                  <View style={styles.kpiBox}>
                    <Text style={styles.kpiLabel}>CNP</Text>
                    <Text style={[styles.kpiVal, { color: COLORS.amber }]}>{stats.cnpCalls}</Text>
                  </View>
                  <View style={styles.kpiBox}>
                    <Text style={styles.kpiLabel}>Talk Time</Text>
                    <Text style={styles.kpiVal}>{fmtDuration(stats.totalTalkTime)}</Text>
                  </View>
                </View>
              </View>

              {/* SEARCH */}
              <View style={styles.searchBox}>
                <TextInput
                  placeholder="Search customer name or phone..."
                  placeholderTextColor={COLORS.subtle}
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  style={styles.searchInput}
                />
                {searchQuery.length > 0 && (
                  <TouchableOpacity onPress={() => setSearchQuery('')}>
                    <Text style={styles.searchClear}>Clear</Text>
                  </TouchableOpacity>
                )}
              </View>

              {/* CATEGORY FILTER CHIPS */}
              <View style={styles.tabBar}>
                {[
                  { id: 'all', label: `All (${stats.dialedCalls + stats.missedCalls})` },
                  { id: 'connected', label: `Connected (${stats.connectedCalls})` },
                  { id: 'cnp', label: `CNP (${stats.cnpCalls})` },
                  { id: 'missed', label: `Missed (${pendingMissedBadgeCount})` },
                ].map((tab) => {
                  const active = categoryFilter === tab.id;
                  return (
                    <TouchableOpacity
                      key={tab.id}
                      onPress={() => setCategoryFilter(tab.id)}
                      style={[styles.catBtn, active && styles.catBtnActive]}
                    >
                      <Text style={[styles.catBtnText, active && styles.catBtnTextActive]}>
                        {tab.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          }
          ListEmptyComponent={
            <View style={styles.emptyContainer}>
              <Text style={styles.emptyTitle}>No Calls Found</Text>
              <Text style={styles.emptySub}>
                Pull down to sync your latest phone call logs.
              </Text>
            </View>
          }
          renderItem={({ item }) => {
            const isConnected = item.callType === 'outgoing' && item.duration > 0;
            const isCNP = item.callType === 'outgoing' && item.duration === 0;
            const isMissed = item.callType === 'missed';
            const isIncomingConnected = item.callType === 'incoming' && item.duration > 0;

            return (
              <View style={styles.callCard}>
                <View style={styles.callTopRow}>
                  <TouchableOpacity
                    style={{ flex: 1, paddingRight: 8 }}
                    activeOpacity={0.7}
                    onPress={() => openCustomerHistory(item.phoneNumber, item.leadName)}
                  >
                    <View style={styles.nameFlagRow}>
                      <Text style={styles.customerName} numberOfLines={1}>
                        {item.leadName || 'Customer Lead'}
                      </Text>
                      {item.isDuplicate && (
                        <View style={styles.dupBadge}>
                          <Text style={styles.dupBadgeText}>Dup</Text>
                        </View>
                      )}
                      {item.status === 'unmatched' && (
                        <View style={styles.newBadge}>
                          <Text style={styles.newBadgeText}>New</Text>
                        </View>
                      )}
                    </View>
                    <Text style={styles.customerPhone}>
                      {item.phoneNumber} •{' '}
                      {new Date(item.timestamp).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </Text>
                    {!!item.notes && (
                      <Text style={styles.callNotePreview} numberOfLines={2}>
                        Note: {item.notes}
                      </Text>
                    )}
                  </TouchableOpacity>

                  <View
                    style={[
                      styles.statusPill,
                      isConnected || isIncomingConnected
                        ? styles.pillTeal
                        : isCNP
                        ? styles.pillAmber
                        : item.status === 'missed_resolved'
                        ? styles.pillTeal
                        : styles.pillRose,
                    ]}
                  >
                    <Text
                      style={[
                        styles.statusPillText,
                        isConnected || isIncomingConnected
                          ? { color: COLORS.primary }
                          : isCNP
                          ? { color: COLORS.amber }
                          : item.status === 'missed_resolved'
                          ? { color: COLORS.primary }
                          : { color: COLORS.rose },
                      ]}
                    >
                      {isConnected
                        ? fmtDuration(item.duration)
                        : isIncomingConnected
                        ? `In ${fmtDuration(item.duration)}`
                        : isCNP
                        ? item.attemptCount > 1
                          ? `CNP ${item.attemptCount}x`
                          : 'CNP'
                        : item.status === 'missed_resolved'
                        ? 'Resolved'
                        : item.missedCount > 1
                        ? `Missed ${item.missedCount}x`
                        : 'Missed'}
                    </Text>
                  </View>
                </View>

                <View style={styles.cardActionRow}>
                  {item.status === 'unmatched' && (
                    <TouchableOpacity
                      style={styles.outlineBtn}
                      onPress={() => handleOpenAddLead(item.phoneNumber)}
                    >
                      <Text style={styles.outlineBtnText}>+ Lead</Text>
                    </TouchableOpacity>
                  )}
                  {isMissed && item.status === 'missed_pending' && item._id && (
                    <TouchableOpacity
                      style={styles.resolveBtn}
                      onPress={() => handleResolveMissed(item._id)}
                    >
                      <Text style={styles.resolveBtnText}>Mark Resolved</Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity
                    style={styles.outlineBtn}
                    onPress={() => handleWhatsApp(item.phoneNumber)}
                  >
                    <Text style={styles.outlineBtnText}>WhatsApp</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.primaryActionBtn}
                    onPress={() => handleDial(item.phoneNumber, item.leadName)}
                  >
                    <Text style={styles.primaryActionText}>Call</Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          }}
        />
      )}

      {/* TAB 2: PENDING MISSED QUEUE */}
      {activeTab === 'missed' && (
        <FlatList
          data={pendingMissedFeed}
          keyExtractor={(item, index) => String(item._id || item.phoneNumber || index)}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={syncAndRefreshAll}
              tintColor={COLORS.primary}
              colors={[COLORS.primary]}
            />
          }
          contentContainerStyle={styles.listContent}
          ListHeaderComponent={
            <Text style={styles.sectionHeader}>
              PENDING CALLBACKS ({pendingMissedFeed.length})
            </Text>
          }
          ListEmptyComponent={
            <View style={styles.emptyContainer}>
              <Text style={styles.emptyTitle}>All Missed Calls Handled</Text>
              <Text style={styles.emptySub}>
                No pending missed calls or red alerts remaining.
              </Text>
            </View>
          }
          renderItem={({ item }) => (
            <View style={[styles.callCard, { borderColor: 'rgba(244, 63, 94, 0.35)' }]}>
              <View style={styles.callTopRow}>
                <TouchableOpacity
                  style={{ flex: 1 }}
                  onPress={() => openCustomerHistory(item.phoneNumber, item.leadName)}
                >
                  <Text style={styles.customerName}>{item.leadName || 'Inbound Caller'}</Text>
                  <Text style={styles.customerPhone}>
                    {item.phoneNumber} •{' '}
                    {new Date(item.timestamp).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </Text>
                </TouchableOpacity>
                <View style={[styles.statusPill, styles.pillRose]}>
                  <Text style={[styles.statusPillText, { color: COLORS.rose }]}>
                    {item.missedCount > 1 ? `${item.missedCount}x Missed` : 'Callback Needed'}
                  </Text>
                </View>
              </View>
              <View style={styles.cardActionRow}>
                {item._id && (
                  <TouchableOpacity
                    style={styles.resolveBtn}
                    onPress={() => handleResolveMissed(item._id)}
                  >
                    <Text style={styles.resolveBtnText}>Mark Resolved</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity
                  style={styles.primaryActionBtn}
                  onPress={() => handleDial(item.phoneNumber, item.leadName)}
                >
                  <Text style={styles.primaryActionText}>Call Back</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
        />
      )}

      {/* TAB 3: DAILY TASKS */}
      {activeTab === 'tasks' && (
        <FlatList
          data={filteredTasks}
          keyExtractor={(item, index) => String(item._id || index)}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={syncAndRefreshAll}
              tintColor={COLORS.primary}
              colors={[COLORS.primary]}
            />
          }
          contentContainerStyle={styles.listContent}
          ListHeaderComponent={
            <View style={styles.headerStack}>
              <Text style={styles.sectionHeader}>TODAY&apos;S TASKS ({filteredTasks.length})</Text>
              <View style={styles.searchBox}>
                <TextInput
                  placeholder="Search tasks..."
                  placeholderTextColor={COLORS.subtle}
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  style={styles.searchInput}
                />
              </View>
            </View>
          }
          ListEmptyComponent={
            <View style={styles.emptyContainer}>
              <Text style={styles.emptyTitle}>No Tasks Assigned</Text>
              <Text style={styles.emptySub}>Pull down to refresh your daily CRM tasks.</Text>
            </View>
          }
          renderItem={({ item }) => {
            const name = item.name || item.lead?.name || 'Customer';
            const phone = item.phone || item.lead?.phone || '';
            return (
              <View style={styles.callCard}>
                <View style={styles.callTopRow}>
                  <TouchableOpacity
                    style={{ flex: 1, paddingRight: 8 }}
                    onPress={() => openCustomerHistory(phone, name)}
                  >
                    <Text style={styles.customerName} numberOfLines={1}>
                      {name}
                    </Text>
                    <Text style={styles.customerPhone}>{phone || 'No phone'}</Text>
                  </TouchableOpacity>
                  <View style={[styles.statusPill, styles.pillAmber]}>
                    <Text style={[styles.statusPillText, { color: COLORS.amber }]}>
                      {(item.status || 'pending').toUpperCase()}
                    </Text>
                  </View>
                </View>
                {!!phone && (
                  <View style={styles.cardActionRow}>
                    <TouchableOpacity
                      style={styles.outlineBtn}
                      onPress={() => handleWhatsApp(phone)}
                    >
                      <Text style={styles.outlineBtnText}>WhatsApp</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.primaryActionBtn}
                      onPress={() => handleDial(phone, name)}
                    >
                      <Text style={styles.primaryActionText}>Call</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>
            );
          }}
        />
      )}

      {/* TAB 4: SETUP & DEVICE HEALTH */}
      {activeTab === 'setup' && (
        <ScrollView contentContainerStyle={styles.listContent}>
          <Text style={styles.sectionHeader}>DEVICE & SIM SETUP</Text>

          <View style={styles.heroCard}>
            <Text style={styles.setupTitle}>Office SIM Filter</Text>
            <Text style={styles.setupSub}>
              Choose which SIM slot should be synced to the CRM.
            </Text>
            <View style={styles.simRow}>
              {[
                { id: 'all', label: 'All SIMs' },
                { id: '0', label: 'SIM 1' },
                { id: '1', label: 'SIM 2' },
              ].map((opt) => (
                <TouchableOpacity
                  key={opt.id}
                  style={[styles.simBtn, officeSimSlot === opt.id && styles.simBtnActive]}
                  onPress={() => handleSelectSimSlot(opt.id)}
                >
                  <Text
                    style={[
                      styles.simBtnText,
                      officeSimSlot === opt.id && styles.simBtnTextActive,
                    ]}
                  >
                    {opt.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>

          <View style={styles.heroCard}>
            <Text style={styles.setupTitle}>Sync Health & Permissions</Text>
            <Text style={styles.setupSub}>
              Last Sync: {formatSyncTime(lastSyncTime)} • Offline Queue: {pendingQueueCount}
            </Text>
            <TouchableOpacity style={styles.setupBtn} onPress={openBatterySettings}>
              <Text style={styles.setupBtnText}>Disable Battery Optimization</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.setupBtn, { marginTop: 8, backgroundColor: COLORS.primary }]}
              onPress={syncAndRefreshAll}
            >
              <Text style={[styles.setupBtnText, { color: '#042F2E' }]}>
                Force Sync Now
              </Text>
            </TouchableOpacity>
          </View>

          <TouchableOpacity style={styles.logoutFullBtn} onPress={handleLogout}>
            <Text style={styles.logoutFullText}>Log Out ({user.employeeId || user.name})</Text>
          </TouchableOpacity>
        </ScrollView>
      )}

      {/* BOTTOM NAVIGATION BAR */}
      <View style={styles.bottomNav}>
        {[
          { id: 'calls', label: 'Calls' },
          {
            id: 'missed',
            label: pendingMissedBadgeCount > 0 ? `Missed (${pendingMissedBadgeCount})` : 'Missed',
          },
          { id: 'tasks', label: `Tasks (${dailyTasks.length})` },
          { id: 'setup', label: 'Setup' },
        ].map((nav) => {
          const active = activeTab === nav.id;
          return (
            <TouchableOpacity
              key={nav.id}
              style={[styles.navItem, active && styles.navItemActive]}
              onPress={() => setActiveTab(nav.id)}
            >
              <Text
                style={[
                  styles.navLabel,
                  active && styles.navLabelActive,
                  nav.id === 'missed' && pendingMissedBadgeCount > 0 && !active
                    ? { color: COLORS.rose }
                    : null,
                ]}
              >
                {nav.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* POST-CALL SUMMARY BOTTOM SHEET */}
      <Modal visible={!!postCallModal} transparent animationType="slide">
        <View style={styles.sheetOverlay}>
          <View style={styles.sheetCard}>
            <View style={styles.sheetHandle} />
            <Text style={styles.sheetTitle}>Call Summary</Text>
            <Text style={styles.sheetSub}>
              {postCallModal?.leadName} • {postCallModal?.phoneNumber}
            </Text>

            <View style={styles.chipWrap}>
              {DISPOSITION_CHIPS.map((chip) => {
                const active = postCallDisposition === chip;
                return (
                  <TouchableOpacity
                    key={chip}
                    style={[styles.dispChip, active && styles.dispChipActive]}
                    onPress={() => setPostCallDisposition(active ? '' : chip)}
                  >
                    <Text style={[styles.dispChipText, active && styles.dispChipTextActive]}>
                      {chip}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <TextInput
              placeholder="Add quick call note (optional)..."
              placeholderTextColor={COLORS.subtle}
              value={postCallNote}
              onChangeText={setPostCallNote}
              style={[styles.input, { marginTop: 12 }]}
              multiline
            />

            <Text style={styles.reminderLabel}>Callback Reminder (Optional)</Text>
            <View style={styles.simRow}>
              {[
                { id: '15m', label: '15 min' },
                { id: '1h', label: '1 hour' },
                { id: 'tomorrow', label: 'Tomorrow 10 AM' },
              ].map((r) => {
                const active = reminderChoice === r.id;
                return (
                  <TouchableOpacity
                    key={r.id}
                    style={[styles.simBtn, active && styles.simBtnActive]}
                    onPress={() => setReminderChoice(active ? null : r.id)}
                  >
                    <Text style={[styles.simBtnText, active && styles.simBtnTextActive]}>
                      {r.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={styles.sheetBtnRow}>
              <TouchableOpacity
                style={styles.sheetSkipBtn}
                onPress={() => setPostCallModal(null)}
              >
                <Text style={styles.sheetSkipText}>Skip</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.sheetSaveBtn}
                onPress={handleSavePostCallNote}
                disabled={savingNote}
              >
                <Text style={styles.sheetSaveText}>
                  {savingNote ? 'Saving...' : 'Save to CRM'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* CUSTOMER HISTORY BOTTOM SHEET */}
      <Modal visible={!!historyModal} transparent animationType="slide">
        <View style={styles.sheetOverlay}>
          <View style={[styles.sheetCard, { maxHeight: '80%' }]}>
            <View style={styles.sheetHandle} />
            <Text style={styles.sheetTitle}>{historyModal?.leadName}</Text>
            <Text style={styles.sheetSub}>{historyModal?.phoneNumber}</Text>

            {historyModal?.loading ? (
              <ActivityIndicator color={COLORS.primary} style={{ marginVertical: 20 }} />
            ) : (
              <ScrollView style={{ maxHeight: 280 }}>
                {(historyModal?.logs || []).length === 0 ? (
                  <Text style={styles.emptySub}>No previous CRM call logs found.</Text>
                ) : (
                  historyModal.logs.map((h, i) => (
                    <View key={h._id || i} style={styles.historyRow}>
                      <View style={styles.historyTop}>
                        <Text style={styles.historyType}>
                          {h.callType?.toUpperCase()} • {fmtDuration(h.duration)}
                        </Text>
                        <Text style={styles.historyDate}>
                          {new Date(h.timestamp).toLocaleDateString([], {
                            month: 'short',
                            day: 'numeric',
                          })}{' '}
                          {new Date(h.timestamp).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </Text>
                      </View>
                      <Text style={styles.historyStaff}>Agent: {h.staffId?.name || 'Staff'}</Text>
                      {!!h.notes && <Text style={styles.historyNote}>Note: {h.notes}</Text>}
                    </View>
                  ))
                )}
              </ScrollView>
            )}

            <View style={styles.sheetBtnRow}>
              <TouchableOpacity
                style={styles.sheetSkipBtn}
                onPress={() => setHistoryModal(null)}
              >
                <Text style={styles.sheetSkipText}>Close</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.sheetSaveBtn}
                onPress={() => {
                  const p = historyModal?.phoneNumber;
                  const n = historyModal?.leadName;
                  setHistoryModal(null);
                  handleDial(p, n);
                }}
              >
                <Text style={styles.sheetSaveText}>Call Now</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* ADD NEW LEAD BOTTOM SHEET */}
      <Modal visible={!!addLeadModal} transparent animationType="slide">
        <View style={styles.sheetOverlay}>
          <View style={styles.sheetCard}>
            <View style={styles.sheetHandle} />
            <Text style={styles.sheetTitle}>Add New Lead to CRM</Text>
            <Text style={styles.sheetSub}>Phone: {addLeadModal?.phone}</Text>

            <TextInput
              placeholder="Customer Name *"
              placeholderTextColor={COLORS.subtle}
              value={addLeadModal?.name || ''}
              onChangeText={(v) => setAddLeadModal((prev) => ({ ...prev, name: v }))}
              style={styles.input}
            />

            <View style={[styles.simRow, { marginTop: 10 }]}>
              {['migraine', 'piles'].map((dept) => {
                const active = addLeadModal?.department === dept;
                return (
                  <TouchableOpacity
                    key={dept}
                    style={[styles.simBtn, active && styles.simBtnActive]}
                    onPress={() => setAddLeadModal((prev) => ({ ...prev, department: dept }))}
                  >
                    <Text style={[styles.simBtnText, active && styles.simBtnTextActive]}>
                      {dept.toUpperCase()}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <TextInput
              placeholder="Problem / Note (optional)..."
              placeholderTextColor={COLORS.subtle}
              value={addLeadModal?.note || ''}
              onChangeText={(v) => setAddLeadModal((prev) => ({ ...prev, note: v }))}
              style={styles.input}
            />

            <View style={styles.sheetBtnRow}>
              <TouchableOpacity
                style={styles.sheetSkipBtn}
                onPress={() => setAddLeadModal(null)}
              >
                <Text style={styles.sheetSkipText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.sheetSaveBtn}
                onPress={handleSaveNewLead}
                disabled={savingLead}
              >
                <Text style={styles.sheetSaveText}>
                  {savingLead ? 'Adding...' : 'Create Lead'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

// -------------------------------------------------------------
// STYLES (Midnight Slate & Teal-Gold Enterprise Theme)
// -------------------------------------------------------------
const styles = StyleSheet.create({
  loginContainer: {
    flex: 1,
    backgroundColor: COLORS.bg,
    justifyContent: 'center',
    padding: 20,
  },
  loginBox: {
    backgroundColor: COLORS.card,
    borderRadius: 24,
    padding: 24,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  brandMark: {
    width: 56,
    height: 56,
    borderRadius: 16,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: COLORS.primary,
    alignSelf: 'center',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  brandMarkText: { color: COLORS.primary, fontSize: 26, fontWeight: '900' },
  brandTitle: {
    color: COLORS.text,
    fontSize: 20,
    fontWeight: '800',
    textAlign: 'center',
    letterSpacing: 1,
  },
  brandSubtitle: {
    color: COLORS.muted,
    fontSize: 12,
    textAlign: 'center',
    marginTop: 4,
    marginBottom: 24,
  },
  inputGroup: { marginBottom: 14 },
  inputLabel: { color: COLORS.muted, fontSize: 12, fontWeight: '600', marginBottom: 6 },
  input: {
    backgroundColor: COLORS.bg,
    color: COLORS.text,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    fontSize: 13,
  },
  loginBtn: {
    backgroundColor: COLORS.primary,
    paddingVertical: 14,
    borderRadius: 12,
    alignItems: 'center',
    marginTop: 8,
  },
  loginBtnText: { color: '#042F2E', fontSize: 14, fontWeight: '800' },
  loginFooter: { color: COLORS.subtle, fontSize: 11, textAlign: 'center', marginTop: 18 },

  container: { flex: 1, backgroundColor: COLORS.bg },

  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
    backgroundColor: COLORS.bg,
  },
  topLeft: { flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 },
  avatarCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: COLORS.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { color: COLORS.primary, fontSize: 15, fontWeight: '800' },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  userName: { color: COLORS.text, fontSize: 14, fontWeight: '700', maxWidth: 120 },
  livePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: COLORS.primarySoft,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 99,
  },
  liveDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: COLORS.primary },
  livePillText: { color: COLORS.primary, fontSize: 9, fontWeight: '700' },
  userSub: { color: COLORS.muted, fontSize: 10, marginTop: 1 },
  topActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  clockBtn: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10 },
  clockBtnIn: { backgroundColor: COLORS.primary },
  clockBtnOut: { backgroundColor: COLORS.blue },
  clockBtnDone: { backgroundColor: COLORS.border },
  clockBtnText: { color: '#042F2E', fontSize: 11, fontWeight: '800' },
  syncIconBtn: {
    backgroundColor: COLORS.card,
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
  },
  syncIconText: { color: COLORS.text, fontSize: 11, fontWeight: '600' },

  toastBanner: {
    backgroundColor: COLORS.primarySoft,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.primary,
    paddingVertical: 6,
    paddingHorizontal: 12,
  },
  toastText: { color: COLORS.primary, fontSize: 11, fontWeight: '700', textAlign: 'center' },

  listContent: { padding: 12, paddingBottom: 24, gap: 10 },
  headerStack: { gap: 10, marginBottom: 4 },
  sectionHeader: {
    color: COLORS.muted,
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.8,
    marginBottom: 2,
  },

  timeFilterScroll: { gap: 6 },
  timeChip: {
    backgroundColor: COLORS.card,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  timeChipActive: { backgroundColor: COLORS.primary, borderColor: COLORS.primary },
  timeChipText: { color: COLORS.muted, fontSize: 11, fontWeight: '600' },
  timeChipTextActive: { color: '#042F2E', fontWeight: '800' },

  heroCard: {
    backgroundColor: COLORS.card,
    borderRadius: 16,
    padding: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  targetSection: { marginBottom: 10, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  targetRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  targetLabel: { color: COLORS.muted, fontSize: 11, fontWeight: '600' },
  targetValue: { color: COLORS.primary, fontSize: 11, fontWeight: '700' },
  progressTrack: { height: 6, backgroundColor: COLORS.bg, borderRadius: 4, overflow: 'hidden' },
  progressFill: { height: 6, backgroundColor: COLORS.primary, borderRadius: 4 },
  kpiGrid: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  kpiBox: { flex: 1 },
  kpiLabel: { color: COLORS.muted, fontSize: 10, fontWeight: '600' },
  kpiVal: { color: COLORS.text, fontSize: 15, fontWeight: '800', marginTop: 2 },
  kpiPct: { fontSize: 11, fontWeight: '600', color: COLORS.muted },

  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.card,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  searchInput: { flex: 1, color: COLORS.text, paddingVertical: 9, fontSize: 12 },
  searchClear: { color: COLORS.muted, fontSize: 11, fontWeight: '700' },

  tabBar: {
    flexDirection: 'row',
    backgroundColor: COLORS.card,
    borderRadius: 10,
    padding: 3,
    borderWidth: 1,
    borderColor: COLORS.border,
    gap: 4,
  },
  catBtn: { flex: 1, paddingVertical: 6, borderRadius: 8, alignItems: 'center' },
  catBtnActive: { backgroundColor: COLORS.primary },
  catBtnText: { color: COLORS.muted, fontSize: 10, fontWeight: '600' },
  catBtnTextActive: { color: '#042F2E', fontWeight: '800' },

  callCard: {
    backgroundColor: COLORS.card,
    borderRadius: 14,
    padding: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    gap: 10,
  },
  callTopRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  nameFlagRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  customerName: { color: COLORS.text, fontSize: 13, fontWeight: '700', flexShrink: 1 },
  dupBadge: {
    backgroundColor: COLORS.amberSoft,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
  },
  dupBadgeText: { color: COLORS.amber, fontSize: 9, fontWeight: '700' },
  newBadge: {
    backgroundColor: COLORS.blueSoft,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
  },
  newBadgeText: { color: COLORS.blue, fontSize: 9, fontWeight: '700' },
  customerPhone: { color: COLORS.muted, fontSize: 11, fontFamily: 'monospace', marginTop: 2 },
  callNotePreview: { color: COLORS.primary, fontSize: 11, marginTop: 4, fontStyle: 'italic' },
  statusPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 99 },
  pillTeal: { backgroundColor: COLORS.primarySoft },
  pillAmber: { backgroundColor: COLORS.amberSoft },
  pillRose: { backgroundColor: COLORS.roseSoft },
  statusPillText: { fontSize: 10, fontWeight: '700' },

  cardActionRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  outlineBtn: {
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  outlineBtnText: { color: COLORS.muted, fontSize: 11, fontWeight: '600' },
  resolveBtn: {
    backgroundColor: COLORS.primarySoft,
    borderWidth: 1,
    borderColor: COLORS.primary,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  resolveBtnText: { color: COLORS.primary, fontSize: 11, fontWeight: '700' },
  primaryActionBtn: {
    backgroundColor: COLORS.primary,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 8,
  },
  primaryActionText: { color: '#042F2E', fontSize: 11, fontWeight: '800' },

  setupTitle: { color: COLORS.text, fontSize: 14, fontWeight: '700' },
  setupSub: { color: COLORS.muted, fontSize: 12, marginTop: 4, marginBottom: 12 },
  setupBtn: {
    backgroundColor: COLORS.cardAlt,
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingVertical: 11,
    borderRadius: 10,
    alignItems: 'center',
  },
  setupBtnText: { color: COLORS.text, fontSize: 12, fontWeight: '700' },
  logoutFullBtn: {
    backgroundColor: COLORS.roseSoft,
    borderWidth: 1,
    borderColor: COLORS.rose,
    paddingVertical: 12,
    borderRadius: 12,
    alignItems: 'center',
  },
  logoutFullText: { color: COLORS.rose, fontSize: 13, fontWeight: '700' },

  bottomNav: {
    flexDirection: 'row',
    backgroundColor: COLORS.card,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
    paddingVertical: 8,
    paddingHorizontal: 8,
    gap: 6,
  },
  navItem: { flex: 1, paddingVertical: 8, borderRadius: 10, alignItems: 'center' },
  navItemActive: { backgroundColor: COLORS.primarySoft },
  navLabel: { color: COLORS.muted, fontSize: 11, fontWeight: '600' },
  navLabelActive: { color: COLORS.primary, fontWeight: '800' },

  emptyContainer: { alignItems: 'center', paddingVertical: 40 },
  emptyTitle: { color: COLORS.text, fontSize: 14, fontWeight: '700' },
  emptySub: { color: COLORS.subtle, fontSize: 12, textAlign: 'center', marginTop: 4 },

  sheetOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.65)',
    justifyContent: 'flex-end',
  },
  sheetCard: {
    backgroundColor: COLORS.card,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: 20,
    borderTopWidth: 1,
    borderColor: COLORS.border,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: COLORS.border,
    alignSelf: 'center',
    marginBottom: 12,
  },
  sheetTitle: { color: COLORS.text, fontSize: 16, fontWeight: '800' },
  sheetSub: { color: COLORS.muted, fontSize: 12, marginTop: 2, marginBottom: 14 },

  simRow: { flexDirection: 'row', gap: 8 },
  simBtn: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: COLORS.bg,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
  },
  simBtnActive: { backgroundColor: COLORS.primary, borderColor: COLORS.primary },
  simBtnText: { color: COLORS.muted, fontSize: 11, fontWeight: '700' },
  simBtnTextActive: { color: '#042F2E', fontWeight: '800' },

  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  dispChip: {
    backgroundColor: COLORS.bg,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  dispChipActive: { backgroundColor: COLORS.primary, borderColor: COLORS.primary },
  dispChipText: { color: COLORS.muted, fontSize: 11, fontWeight: '600' },
  dispChipTextActive: { color: '#042F2E', fontWeight: '800' },

  reminderLabel: {
    color: COLORS.muted,
    fontSize: 11,
    fontWeight: '700',
    marginTop: 12,
    marginBottom: 6,
  },
  sheetBtnRow: { flexDirection: 'row', gap: 10, marginTop: 16 },
  sheetSkipBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: COLORS.bg,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
  },
  sheetSkipText: { color: COLORS.muted, fontWeight: '700' },
  sheetSaveBtn: {
    flex: 2,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: COLORS.primary,
    alignItems: 'center',
  },
  sheetSaveText: { color: '#042F2E', fontWeight: '800' },

  historyRow: {
    backgroundColor: COLORS.bg,
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: COLORS.border,
    marginBottom: 8,
  },
  historyTop: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4 },
  historyType: { color: COLORS.primary, fontSize: 11, fontWeight: '800' },
  historyDate: { color: COLORS.subtle, fontSize: 10 },
  historyStaff: { color: COLORS.muted, fontSize: 11 },
  historyNote: { color: COLORS.text, fontSize: 11, marginTop: 4, fontStyle: 'italic' },
});
