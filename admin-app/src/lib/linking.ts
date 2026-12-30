// Addresses for the browser build. Without them every screen shares one URL:
// the browser's back button leaves the app, and a refresh loses your place.
// The phone app has no links to handle, so there it stays off.
import { Platform } from 'react-native';
import type { LinkingOptions } from '@react-navigation/native';

const id = { id: Number };

export const linking: LinkingOptions<any> | undefined = Platform.OS !== 'web' ? undefined : {
  prefixes: [],
  config: {
    path: __DEV__ ? undefined : 'admin-app',
    // A refresh on an inner screen still gets the home tabs under it, so the
    // screen's own back button has somewhere to go.
    initialRouteName: 'Tabs',
    screens: {
      Tabs: { path: '', screens: { QueueTab: '', MoreTab: 'all' } },
      Orders: 'orders',
      Listings: 'listings',
      Shops: 'shops',
      Moderation: 'moderation',
      Users: 'users',
      Promote: 'promote',
      Settings: 'settings',
      Store: 'store',
      Chats: { path: 'chats', parse: { chat_id: Number } },
      // The pre-picked listing is a whole object: it stays out of the address,
      // and a refresh opens the picker instead.
      Social: { path: 'social', stringify: { listing: () => 'undefined' } },
      Catalog: 'catalog',
      Inspection: 'inspection',
      Overview: 'overview',
      Growth: 'growth',
      ShopReview: 'shop-review',
      ReportDetail: { path: 'reports/:id', parse: id },
      Post: { path: 'posts/:id', parse: { ...id, inspectionId: Number } },
      ChatThread: { path: 'chat-review/:id', parse: id },
    },
  },
};
