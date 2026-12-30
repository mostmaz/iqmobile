// Server codes → Arabic, in one place. Unknown codes fall through as-is, so a
// code this build has not learned shows up as itself rather than as nothing.
import { CONDITIONS, GOVERNORATES } from './constants';

export const REASON_AR: Record<string, string> = {
  fake_listing: 'إعلان وهمي',
  wrong_specs: 'مواصفات خاطئة',
  scam_attempt: 'محاولة احتيال',
  inappropriate_chat: 'رسائل مسيئة',
  bypass_attempt: 'محاولة تجاوز',
  other: 'أخرى',
};

/** What to look for, per reason — the reporter sends a category, not a story. */
export const REASON_CHECK_AR: Record<string, string> = {
  fake_listing: 'تحقّق: هل الصور للجهاز نفسه أم من الإنترنت؟ هل السعر أقل من المعقول؟ هل للبائع إعلانات أو مبيعات سابقة؟',
  wrong_specs: 'تحقّق: هل الموديل والذاكرة والحالة المكتوبة تطابق الصور والوصف؟',
  scam_attempt: 'تحقّق: هل طُلب عربون أو تحويل قبل رؤية الجهاز؟ هل عليه بلاغات سابقة؟',
  inappropriate_chat: 'اقرأ المحادثة: هل فيها شتائم أو تهديد أو تحرّش؟',
};

export const REPORT_STATUS_AR: Record<string, string> = {
  open: 'مفتوح', reviewed: 'تمت مراجعته', dismissed: 'متجاهَل',
};

export const TARGET_AR: Record<string, string> = {
  listing: 'إعلان', chat: 'محادثة', user: 'مستخدم',
};

export const LISTING_STATUS_AR: Record<string, string> = {
  active: 'نشط', reserved: 'محجوز', sold: 'مباع', expired: 'منتهي', removed: 'محذوف',
};

/**
 * A post's status in words. "removed" alone reads as deleted, but two kinds
 * are only out of sight: held by the check, and hidden with a banned seller.
 */
export function listingStatusAr(l: { status?: string | null; review_hold?: number; ban_hidden_status?: string | null }): string {
  if (l.ban_hidden_status) return 'مخفي، صاحبه محظور';
  if (l.review_hold) return 'محجوب للمراجعة';
  return LISTING_STATUS_AR[l.status || ''] || l.status || '';
}

export const VERDICT_AR: Record<string, string> = {
  defective: 'عيب مؤكد', suspect: 'مشكوك', clean: 'سليم',
};
export const CONFIDENCE_AR: Record<string, string> = {
  low: 'منخفضة', medium: 'متوسطة', high: 'عالية',
};

export const DEFECT_AR: Record<string, string> = {
  cracked_screen: 'شاشة مكسورة',
  cracked_back: 'ظهر مكسور',
  dent_or_bend: 'انبعاج',
  deep_scratches: 'خدوش عميقة',
  screen_defect: 'عيب بالشاشة',
  touch_fault: 'مشكلة باللمس',
  water_damage: 'أثر ماء',
  missing_part: 'قطعة ناقصة',
  not_powering_on: 'لا يشتغل',
  battery_fault: 'عطل بطارية',
  locked_account: 'حساب مقفول',
  repaired_before: 'مُصلَّح سابقاً',
  not_a_device_photo: 'ليست صورة الجهاز',
};
export type Defect = { kind: string; source?: string; evidence?: string };

// Mirrors mobile/src/lib/conditionDetails.ts — the seller's own answers.
const DETAIL_AR: Record<string, { label: string; values: Record<string, string> }> = {
  screen: {
    label: 'الشاشة',
    values: {
      clean: 'بلا خدوش', scratches: 'خدوش', cracked: 'مكسورة',
      display_fault: 'عيب بالعرض أو اللمس', replaced: 'مبدّلة', unknown: 'غير معروف',
    },
  },
  body: {
    label: 'الهيكل',
    values: {
      clean: 'نظيف', scratches: 'خدوش', dents: 'ضربات أو انحناء',
      cracked_back: 'ظهر مكسور', unknown: 'غير معروف',
    },
  },
  repairs: {
    label: 'الإصلاحات',
    values: {
      none: 'لا شيء', screen_replaced: 'الشاشة مبدّلة', battery_replaced: 'البطارية مبدّلة',
      other_repair: 'إصلاح آخر', unknown: 'غير معروف',
    },
  },
  water: { label: 'ضرر الماء', values: { no: 'لا', yes: 'نعم', unknown: 'غير معروف' } },
};

export function conditionDetailRows(details: Record<string, string> | null | undefined): [string, string][] {
  return Object.entries(DETAIL_AR)
    .filter(([k]) => details?.[k])
    .map(([k, f]) => [f.label, f.values[details![k]] || details![k]]);
}

export const governorateAr = (v?: string | null) =>
  GOVERNORATES.find((g) => g.value === v)?.label || v || '';
export const conditionAr = (v?: string | null) =>
  CONDITIONS.find((c) => c.value === v)?.label || (v === 'sealed' ? 'مختوم' : v || '');
