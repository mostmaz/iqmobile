// Browser session storage. SecureStore has no web implementation (every call
// throws), so this is localStorage, the same place the dashboard keeps its
// token — and the same key, so signing in to one signs you in to the other.
// Admin tokens expire after 7 days.
export const storage = {
  async get(key: string): Promise<string | null> { return window.localStorage.getItem(key); },
  async set(key: string, value: string): Promise<void> { window.localStorage.setItem(key, value); },
  async remove(key: string): Promise<void> { window.localStorage.removeItem(key); },
};
