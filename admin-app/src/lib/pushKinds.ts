export type AdminPushKind =
  | 'order.new' | 'video.new' | 'listing.new' | 'listing.review' | 'shop.new'
  | 'report.new' | 'device.suggested' | 'feature.requested' | 'sticker.request';

export const KIND_LABEL: Record<AdminPushKind, string> = {
  'order.new': 'طلب جديد',
  'video.new': 'فيديو بانتظار الموافقة',
  'listing.new': 'إعلان جديد',
  'listing.review': 'إعلان حجبه الفحص',
  'shop.new': 'متجر جديد',
  'report.new': 'بلاغ جديد',
  'device.suggested': 'جهاز مقترح',
  'feature.requested': 'طلب ترويج',
  'sticker.request': 'ملصق QR',
};

/** What a notification carries besides its text; ids of the thing it is about. */
export type PushData = { listing_id?: number; inspection_id?: number | null };
