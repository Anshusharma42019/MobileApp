import * as TaskManager from 'expo-task-manager';
import * as BackgroundFetch from 'expo-background-fetch';
import { syncDeviceCallLogs } from './apiClient';

export const BACKGROUND_CALL_SYNC_TASK = 'TRIVEN_BACKGROUND_CALL_SYNC';

let CallLog = null;
try {
  CallLog = require('react-native-call-log');
  if (CallLog?.default) CallLog = CallLog.default;
} catch (e) {
  console.log('CallLog native module not found in background context');
}

// Define the 20-minute background task
TaskManager.defineTask(BACKGROUND_CALL_SYNC_TASK, async () => {
  try {
    const result = await syncDeviceCallLogs(CallLog);
    if (result.status === 'no_token' || result.status === 'no_data') {
      return BackgroundFetch.BackgroundFetchResult.NoData;
    }
    console.log('[BackgroundFetch] Synced calls:', result.synced, 'at', result.syncedAt);
    return BackgroundFetch.BackgroundFetchResult.NewData;
  } catch (err) {
    console.log('[BackgroundFetch] Sync error:', err.message);
    return BackgroundFetch.BackgroundFetchResult.Failed;
  }
});

// Helper to register the background task with a 20-minute interval
export const registerBackgroundSync = async () => {
  try {
    const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_CALL_SYNC_TASK);
    if (!isRegistered) {
      await BackgroundFetch.registerTaskAsync(BACKGROUND_CALL_SYNC_TASK, {
        minimumInterval: 20 * 60, // 20 minutes in seconds (1200s)
        stopOnTerminate: false, // Continue running in background after app is closed
        startOnBoot: true, // Start task automatically when phone boots
      });
      console.log('[BackgroundFetch] 20-minute auto-sync task registered successfully');
    } else {
      console.log('[BackgroundFetch] 20-minute auto-sync task already registered');
    }
  } catch (error) {
    console.log('[BackgroundFetch] Registration error:', error.message);
  }
};
