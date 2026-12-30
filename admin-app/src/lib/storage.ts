// Where the session is kept. On the phone that is SecureStore: the token is a
// full-privilege credential, and a device backup should not carry it in the
// clear. The browser has its own version in storage.web.ts.
import * as SecureStore from 'expo-secure-store';

export const storage = {
  get: (key: string): Promise<string | null> => SecureStore.getItemAsync(key),
  set: (key: string, value: string): Promise<void> => SecureStore.setItemAsync(key, value),
  remove: (key: string): Promise<void> => SecureStore.deleteItemAsync(key),
};
