// The pieces a moderation decision is made from: the post, the person, and
// the reports about them. Shared so a post looks the same — and carries its
// date — wherever it is mentioned.

import React from 'react';
import { View, Text, Image, TouchableOpacity, Linking } from 'react-native';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { theme, fonts, radius, iqd, deviceTitle } from '../theme';
import { api, API_BASE, ApiError } from '../api/client';
import { Action, ActionRow, Card, Meta } from './kit';
import { dateOf, postedLine, timeAgo } from '../lib/dates';
import { listingStatusAr, REASON_AR, REPORT_STATUS_AR, TARGET_AR, governorateAr } from '../lib/labels';
import { Alert } from '../lib/alert';

// Upload paths come back relative ("/uploads/…"); the <Image> needs a URL.
export const abs = (p: string) => (p.startsWith('http') ? p : `${API_BASE}${p}`);

export type Post = {
  id: number; brand: string; model: string; storage?: string | null;
  asking_price: number | null; status: string | null; cover_image?: string | null;
  created_at?: number | null; seller_id?: number;
  // Set while the post is hidden with its banned seller: the status it had.
  ban_hidden_status?: string | null;
};

export type Person = {
  id: number; name: string; phone: string | null; missing?: boolean;
  is_guest?: boolean; seller_type?: string; suspended_at?: number | null;
  joined_at?: number; governorate?: string; city?: string | null; verified?: boolean;
  rating_avg?: number; rating_count?: number;
  reports_against?: number; reports_made?: number; reports_made_dismissed?: number;
  active_listings?: number; total_listings?: number; sold_listings?: number;
  ban_hidden_listings?: number;
  // The business's own account (house store, price shop): never bannable.
  protected?: boolean;
};

export type ReportRow = {
  id: number; reason: string; detail: string | null; status: string;
  target_kind: string; target_id: number; reporter_id: number; created_at: number;
};

/** When a post went up. One component, so no screen words it differently. */
export function PostDate({ ts }: { ts?: number | null }) {
  return (
    <Text style={{ fontFamily: fonts.ar, fontSize: 11.5, color: theme.info, textAlign: 'right', marginTop: 3 }}>
      {postedLine(ts)}
    </Text>
  );
}

export function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <Text style={{
      fontFamily: fonts.arBold, fontSize: 13, fontWeight: '700', color: theme.subtle,
      textAlign: 'right', marginTop: 8, marginBottom: 7,
    }}>
      {children}
    </Text>
  );
}

export function Tag({ text, tone }: { text: string; tone: string }) {
  return (
    <View style={{ paddingHorizontal: 9, paddingVertical: 3, borderRadius: radius.pill, backgroundColor: tone }}>
      <Text style={{ fontSize: 10.5, fontWeight: '700', color: '#fff' }}>{text}</Text>
    </View>
  );
}

/** A mentioned post. Pressing it opens the post in full. */
export function PostStrip({ post, onPress }: { post: Post; onPress?: () => void }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={!onPress}
      activeOpacity={0.75}
      accessibilityRole="button"
      accessibilityLabel={`فتح الإعلان ${post.id}`}
      style={{
        flexDirection: 'row-reverse', gap: 10, alignItems: 'center',
        marginTop: 8, padding: 9, borderRadius: radius.md, backgroundColor: theme.surfaceAlt,
      }}
    >
      {post.cover_image ? (
        <Image source={{ uri: abs(post.cover_image) }} style={{ width: 54, height: 54, borderRadius: 7 }} />
      ) : null}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontFamily: fonts.arBold, fontSize: 13, color: theme.ink, textAlign: 'right' }}>
          {deviceTitle(post.brand, post.model)}{post.storage ? ` · ${post.storage}` : ''}
        </Text>
        <Text style={{ fontFamily: fonts.ar, fontSize: 11.5, color: theme.subtle, textAlign: 'right', marginTop: 2 }}>
          {post.asking_price ? `${iqd(post.asking_price)} د.ع · ` : ''}#{post.id}
          {post.status ? ` · ${listingStatusAr(post)}` : ''}
        </Text>
        <PostDate ts={post.created_at} />
      </View>
      {onPress ? <Text style={{ fontSize: 20, color: theme.subtle }}>‹</Text> : null}
    </TouchableOpacity>
  );
}

/** Label/value line. */
export function Fact({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <View style={{
      flexDirection: 'row-reverse', gap: 12, paddingVertical: 7,
      borderBottomWidth: 1, borderColor: theme.line,
    }}>
      <Text style={{ width: 96, fontFamily: fonts.ar, fontSize: 12.5, color: theme.subtle, textAlign: 'right' }}>
        {label}
      </Text>
      <Text selectable style={{ flex: 1, fontFamily: fonts.ar, fontSize: 13, color: tone || theme.ink, textAlign: 'right' }}>
        {value}
      </Text>
    </View>
  );
}

/**
 * Someone involved, with what is known about them and a ban button.
 *
 * A ban takes their live posts off the market and lifting it puts the same
 * ones back; both confirms say how many.
 */
export function PersonCard({ person: p, role, onChanged }: {
  person: Person; role: string; onChanged?: () => void;
}) {
  const qc = useQueryClient();
  const ban = useMutation({
    mutationFn: (suspended: boolean) => api(`/admin/users/${p.id}/suspend`, {
      method: 'PATCH', body: JSON.stringify({ suspended, from: 'report_review' }),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-users'] });
      qc.invalidateQueries({ queryKey: ['admin-listings'] });
      onChanged?.();
    },
    onError: (e) => Alert.alert('لم يتغيّر شيء', e instanceof ApiError && e.code === 'protected_account'
      ? 'هذا حساب المتجر ولا يمكن حظره.' : 'تعذّر تنفيذ الحظر. حاول مجدداً.'),
  });

  if (p.missing) {
    return <Card><Meta>{role}</Meta><Meta>الحساب #{p.id} محذوف.</Meta></Card>;
  }
  const banned = !!p.suspended_at;
  const live = p.active_listings || 0;
  const hidden = p.ban_hidden_listings || 0;
  const place = [governorateAr(p.governorate), p.city].filter(Boolean).join(' · ');

  return (
    <Card>
      <View style={{ flexDirection: 'row-reverse', alignItems: 'center', gap: 7 }}>
        <Text style={{ flex: 1, fontFamily: fonts.ar, fontSize: 12, color: theme.subtle, textAlign: 'right' }}>{role}</Text>
        {p.verified ? <Tag text="موثّق" tone={theme.ok} /> : null}
        {p.seller_type === 'shop' ? <Tag text="متجر" tone={theme.info} /> : null}
        {banned ? <Tag text="محظور" tone={theme.danger} /> : null}
      </View>
      <Text selectable style={{ fontFamily: fonts.arBold, fontSize: 16, color: theme.ink, textAlign: 'right', marginTop: 4 }}>
        {p.name || '—'}
      </Text>
      <Text selectable style={{ fontSize: 13, color: theme.subtle, textAlign: 'right', marginTop: 2 }}>
        {p.phone || (p.is_guest ? 'ضيف بدون رقم' : 'بدون رقم')}
      </Text>

      <View style={{ marginTop: 8 }}>
        <Fact
          label="بلاغات ضده"
          value={String(p.reports_against ?? 0)}
          tone={(p.reports_against || 0) > 1 ? theme.warn : undefined}
        />
        <Fact
          label="بلاغات قدّمها"
          value={`${p.reports_made ?? 0}${p.reports_made_dismissed ? ` (${p.reports_made_dismissed} متجاهَلة)` : ''}`}
        />
        <Fact label="إعلاناته" value={`${live} نشط · ${p.sold_listings ?? 0} مباع · ${p.total_listings ?? 0} الكل`} />
        {hidden ? <Fact label="أخفاها الحظر" value={`${hidden} · ترجع عند رفع الحظر`} tone={theme.warn} /> : null}
        {p.rating_count ? <Fact label="التقييم" value={`${Number(p.rating_avg || 0).toFixed(1)} من 5 (عدد التقييمات ${p.rating_count})`} /> : null}
        {place ? <Fact label="المكان" value={place} /> : null}
        {p.joined_at ? <Fact label="انضم" value={dateOf(p.joined_at)} /> : null}
        {p.suspended_at ? <Fact label="حُظر" value={dateOf(p.suspended_at)} tone={theme.danger} /> : null}
      </View>

      <ActionRow>
        {p.phone ? (
          <Action label="اتصال" tone="ok" onPress={() => Linking.openURL(`tel:${p.phone}`).catch(() => {})} />
        ) : null}
        {p.protected ? (
          <Text style={{ flex: 1, fontFamily: fonts.ar, fontSize: 12, color: theme.subtle, textAlign: 'right', alignSelf: 'center' }}>
            حساب المتجر، لا يُحظر
          </Text>
        ) : (
          <Action
            label={banned ? 'رفع الحظر' : 'حظر'}
            tone={banned ? 'neutral' : 'danger'}
            busy={ban.isPending}
            confirm={banned
              ? { title: 'رفع الحظر؟', body: `${p.name} يستطيع استخدام التطبيق مجدداً.${hidden ? ` ترجع إعلاناته المخفية (${hidden}) إلى السوق.` : ''}` }
              : {
                title: 'حظر الحساب؟',
                body: `${p.name}: لا رسائل ولا إعلانات جديدة.${live
                  ? ` إعلاناته النشطة (${live}) تختفي من السوق، وترجع إذا رفعت الحظر.` : ''}`,
              }}
            onPress={() => ban.mutate(!banned)}
          />
        )}
      </ActionRow>
    </Card>
  );
}

/** Another report, one line, opening its own page. */
export function ReportLine({ report: r, onPress }: { report: ReportRow; onPress: () => void }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      activeOpacity={0.75}
      accessibilityRole="button"
      style={{
        flexDirection: 'row-reverse', alignItems: 'center', gap: 10, paddingVertical: 10,
        borderBottomWidth: 1, borderColor: theme.line,
      }}
    >
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ fontFamily: fonts.arBold, fontSize: 13, color: theme.ink, textAlign: 'right' }}>
          {REASON_AR[r.reason] || r.reason}
        </Text>
        <Text style={{ fontFamily: fonts.ar, fontSize: 11.5, color: theme.subtle, textAlign: 'right', marginTop: 2 }}>
          {TARGET_AR[r.target_kind] || r.target_kind} #{r.target_id} · {timeAgo(r.created_at)} · {REPORT_STATUS_AR[r.status] || r.status}
        </Text>
      </View>
      <Text style={{ fontSize: 20, color: theme.subtle }}>‹</Text>
    </TouchableOpacity>
  );
}
