// Reports and device suggestions.
//
// Two queues, one screen. They are different data but the same job — read a
// short thing, then approve or dismiss it — and on a phone that is one
// screen with a switch, not two entries buried in a menu.

import React, { useState } from 'react';
import { View, Text, FlatList, RefreshControl, TextInput, TouchableOpacity } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { theme, fonts, radius, deviceTitle } from '../theme';
import { api } from '../api/client';
import { ScreenHeader, ChipRow, Card, Action, ActionRow, ListState, Meta, Title } from '../components/kit';
import { PickerSheet } from '../components/editor';
import { PostStrip, type Post } from '../components/moderation';
import { dateTimeOf, timeAgo } from '../lib/dates';
import { REASON_AR, TARGET_AR } from '../lib/labels';
import { Alert } from '../lib/alert';

type Report = {
  id: number; listing_id: number | null; reason: string; detail: string | null;
  target_kind: string;
  reporter_name: string | null; reporter_phone: string | null; created_at: number;
  listing: Post | null;
  chat: {
    id: number; buyer_name: string | null; seller_name: string | null;
    brand: string | null; model: string | null; message_count: number;
  } | null;
  target_id: number;
};

type Suggestion = {
  id: number; brand: string; model: string; device_type: string;
  user_name: string | null; user_phone: string | null; created_at: number;
  listing_id: number | null;
  listing_brand: string | null; listing_model: string | null;
  listing_price: number | null; listing_status: string | null;
  listing_cover: string | null; listing_created_at: number | null;
};

const TABS = [
  { key: 'reports', label: 'البلاغات' },
  { key: 'devices', label: 'أجهزة مقترحة' },
] as const;

export default function ModerationScreen({ navigation, route }: any) {
  const insets = useSafeAreaInsets();
  const qc = useQueryClient();
  const [tab, setTab] = useState<'reports' | 'devices'>(route?.params?.tab || 'reports');

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['admin-reports'] });
    qc.invalidateQueries({ queryKey: ['admin-suggestions'] });
    qc.invalidateQueries({ queryKey: ['work-queue'] });
  };

  const reports = useQuery({
    queryKey: ['admin-reports'],
    queryFn: () => api<Report[]>('/admin/reports?status=open'),
    enabled: tab === 'reports',
  });
  const suggestions = useQuery({
    queryKey: ['admin-suggestions'],
    queryFn: () => api<Suggestion[]>('/admin/device-suggestions?status=pending'),
    enabled: tab === 'devices',
  });

  const resolveReport = useMutation({
    mutationFn: ({ id, status }: { id: number; status: string }) =>
      api(`/admin/reports/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
    onSuccess: invalidate,
    onError: () => Alert.alert('تعذّر التحديث', 'لم يتم تحديث البلاغ.'),
  });

  // Delete the reported listing AND close the report in one tap. Order:
  // remove the listing first (the actual action), then mark the report
  // reviewed — a failed report-close leaves an open report, which is
  // recoverable; a closed report over a live listing is not.
  const deleteReported = useMutation({
    mutationFn: async ({ reportId, listingId }: { reportId: number; listingId: number }) => {
      await api(`/admin/listings/${listingId}/remove`, { method: 'PATCH' });
      await api(`/admin/reports/${reportId}`, { method: 'PATCH', body: JSON.stringify({ status: 'reviewed' }) });
    },
    onSuccess: invalidate,
    onError: () => Alert.alert('تعذّر الحذف', 'لم يتم حذف الإعلان.'),
  });

  const decideDevice = useMutation({
    mutationFn: ({ id, action, body }: { id: number; action: 'approve' | 'reject'; body?: any }) =>
      api(`/admin/device-suggestions/${id}/${action}`, {
        method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    onSuccess: () => { invalidate(); setFixing(null); },
    onError: () => Alert.alert('تعذّر التحديث', 'لم يتم تنفيذ القرار.'),
  });

  // The other way out of a suggestion: the NAME was wrong, not the
  // catalogue. Re-file the listing under a real brand+device, then reject
  // the suggestion — two calls, and the order matters: if the reject
  // fails, the suggestion stays pending, which is recoverable; a rejected
  // suggestion with an unfixed listing is not.
  const fixListing = useMutation({
    mutationFn: async ({ sug, brand, model }: { sug: Suggestion; brand: string; model: string }) => {
      await api(`/admin/listings/${sug.listing_id}`, {
        method: 'PATCH', body: JSON.stringify({ brand, model }),
      });
      await api(`/admin/device-suggestions/${sug.id}/reject`, { method: 'POST' });
    },
    onSuccess: () => { invalidate(); setFixing(null); },
    onError: () => Alert.alert('تعذّر التعديل', 'لم يتم تعديل الإعلان.'),
  });

  // Correction panel state: which suggestion is open, and its draft values.
  const [fixing, setFixing] = useState<number | null>(null);
  const [fixBrand, setFixBrand] = useState('');
  const [fixModel, setFixModel] = useState('');
  const [devicePickerOpen, setDevicePickerOpen] = useState(false);

  const brands = useQuery({
    queryKey: ['brands'],
    queryFn: () => api<{ name: string }[]>('/brands'),
    staleTime: 10 * 60 * 1000,
    enabled: tab === 'devices',
  });

  function openFix(item: Suggestion) {
    setFixing(item.id);
    setFixBrand(item.brand || '');
    setFixModel(item.model || '');
  }

  const active = tab === 'reports' ? reports : suggestions;
  const rows: any[] = (active.data as any[]) || [];

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <ScreenHeader title="الإشراف" onBack={() => navigation.goBack()} />
      <ChipRow options={TABS as any} value={tab} onChange={setTab as any} />

      <FlatList
        data={rows}
        keyExtractor={(r) => `${tab}-${r.id}`}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 90 }}
        refreshControl={
          <RefreshControl refreshing={active.isRefetching} onRefresh={active.refetch} tintColor={theme.subtle} />
        }
        ListEmptyComponent={
          <ListState
            loading={active.isLoading}
            error={active.isError ? active.error : false}
            empty={!active.isLoading && !active.isError}
            emptyText={tab === 'reports' ? 'لا بلاغات مفتوحة.' : 'لا أجهزة مقترحة.'}
            onRetry={active.refetch}
          />
        }
        renderItem={({ item }) =>
          tab === 'reports' ? (
            <Card>
              {/* The card itself opens the report: cause, content, both
                  people, history. The buttons below are for the obvious ones. */}
              <TouchableOpacity
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel={`تفاصيل البلاغ ${item.id}`}
                onPress={() => navigation.navigate('ReportDetail', { id: item.id })}
              >
                <View style={{ flexDirection: 'row-reverse', alignItems: 'center', gap: 8 }}>
                  <Text style={{ flex: 1, fontFamily: fonts.arBold, fontSize: 16, color: theme.danger, textAlign: 'right' }}>
                    {REASON_AR[item.reason] || item.reason || 'بلاغ'}
                  </Text>
                  <Text style={{ fontFamily: fonts.arBold, fontSize: 12.5, color: theme.accent }}>التفاصيل ‹</Text>
                </View>
                {item.detail ? <Meta>{item.detail}</Meta> : null}
                <Meta>بلاغ عن {TARGET_AR[item.target_kind] || item.target_kind} · {dateTimeOf(item.created_at)} · {timeAgo(item.created_at)}</Meta>
                <Meta>من {item.reporter_name || '—'}{item.reporter_phone ? ` · ${item.reporter_phone}` : ''}</Meta>
              </TouchableOpacity>

              {/* What was reported, one press from being read in full. */}
              {item.listing ? (
                <PostStrip post={item.listing} onPress={() => navigation.navigate('Post', { id: item.listing.id })} />
              ) : item.listing_id ? (
                <Meta>الإعلان #{item.listing_id} غير موجود (ربما حُذف).</Meta>
              ) : null}
              {item.chat ? (
                <TouchableOpacity
                  activeOpacity={0.75}
                  accessibilityRole="button"
                  accessibilityLabel={`فتح المحادثة ${item.chat.id}`}
                  onPress={() => navigation.navigate('ChatThread', { id: item.chat.id })}
                  style={{
                    flexDirection: 'row-reverse', gap: 10, alignItems: 'center',
                    marginTop: 8, padding: 10, borderRadius: radius.md, backgroundColor: theme.surfaceAlt,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ fontFamily: fonts.arBold, fontSize: 13, color: theme.ink, textAlign: 'right' }}>
                      المشتري {item.chat.buyer_name || '—'} · البائع {item.chat.seller_name || '—'}
                    </Text>
                    <Text style={{ fontFamily: fonts.ar, fontSize: 11.5, color: theme.subtle, textAlign: 'right', marginTop: 2 }}>
                      {item.chat.message_count} رسالة{item.chat.model ? ` · عن ${deviceTitle(item.chat.brand, item.chat.model)}` : ''}
                    </Text>
                  </View>
                  <Text style={{ fontSize: 20, color: theme.subtle }}>‹</Text>
                </TouchableOpacity>
              ) : item.target_kind === 'chat' ? (
                <Meta>المحادثة #{item.target_id} محذوفة.</Meta>
              ) : null}

              <ActionRow>
                {item.listing && item.listing.status !== 'removed' ? (
                  <Action
                    label="حذف الإعلان"
                    tone="danger"
                    busy={deleteReported.isPending}
                    confirm={{ title: 'حذف الإعلان؟', body: `${item.listing.brand} ${item.listing.model} — يُحذف ويُغلق البلاغ.` }}
                    onPress={() => deleteReported.mutate({ reportId: item.id, listingId: item.listing!.id })}
                  />
                ) : null}
                <Action
                  label="تمت المراجعة"
                  tone="primary"
                  busy={resolveReport.isPending}
                  onPress={() => resolveReport.mutate({ id: item.id, status: 'reviewed' })}
                />
                <Action
                  label="تجاهل"
                  busy={resolveReport.isPending}
                  onPress={() => resolveReport.mutate({ id: item.id, status: 'dismissed' })}
                />
              </ActionRow>
            </Card>
          ) : (
            <Card>
              <Title>{deviceTitle(item.brand, item.model)}</Title>
              <Meta>{item.device_type === 'tablet' ? 'جهاز لوحي' : item.device_type === 'accessory' ? 'إكسسوار' : 'هاتف'}</Meta>
              <Meta>اقترحه {item.user_name || '—'}{item.user_phone ? ` · ${item.user_phone}` : ''}</Meta>

              {/* The ad behind the suggestion — the reviewer's real
                  question is "what is this actually selling". */}
              {item.listing_id ? (
                <PostStrip
                  post={{
                    id: item.listing_id, brand: item.listing_brand || '', model: item.listing_model || '',
                    asking_price: item.listing_price, status: item.listing_status,
                    cover_image: item.listing_cover, created_at: item.listing_created_at,
                  }}
                  onPress={() => navigation.navigate('Post', { id: item.listing_id })}
                />
              ) : null}

              {fixing === item.id ? (
                <View style={{ marginTop: 10 }}>
                  <Text style={{ fontFamily: fonts.ar, fontSize: 11.5, color: theme.subtle, textAlign: 'right', marginBottom: 6 }}>
                    الماركة
                  </Text>
                  <View style={{ flexDirection: 'row-reverse', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                    {(brands.data || []).map((b) => (
                      <TouchableOpacity
                        key={b.name}
                        onPress={() => setFixBrand(b.name)}
                        style={{
                          paddingHorizontal: 11, paddingVertical: 6, borderRadius: 999,
                          backgroundColor: fixBrand === b.name ? theme.accent : theme.surface,
                          borderWidth: 1, borderColor: fixBrand === b.name ? theme.accent : theme.line,
                        }}
                      >
                        <Text style={{ fontFamily: fonts.ar, fontSize: 11.5, color: fixBrand === b.name ? '#fff' : theme.subtle }}>
                          {b.name}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                  <Text style={{ fontFamily: fonts.ar, fontSize: 11.5, color: theme.subtle, textAlign: 'right', marginBottom: 6 }}>
                    الجهاز
                  </Text>
                  <View style={{ flexDirection: 'row-reverse', gap: 8 }}>
                    <TextInput
                      value={fixModel}
                      onChangeText={setFixModel}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder="اسم الجهاز…"
                      placeholderTextColor={theme.faint}
                      style={{
                        flex: 1, backgroundColor: theme.surface, borderRadius: radius.lg,
                        borderWidth: 1, borderColor: theme.line,
                        paddingHorizontal: 12, paddingVertical: 10,
                        fontSize: 13.5, color: theme.ink, textAlign: 'right',
                      }}
                    />
                    <TouchableOpacity
                      onPress={() => setDevicePickerOpen(true)}
                      style={{
                        paddingHorizontal: 13, borderRadius: radius.lg, justifyContent: 'center',
                        backgroundColor: theme.surfaceAlt, borderWidth: 1, borderColor: theme.line,
                      }}
                    >
                      <Text style={{ fontFamily: fonts.arBold, fontSize: 12, color: theme.accent }}>اختر</Text>
                    </TouchableOpacity>
                  </View>
                  <PickerSheet
                    visible={devicePickerOpen}
                    title="اختر الجهاز من الكتالوج"
                    load={async (query) => {
                      if (!fixBrand) return [];
                      const rows2 = await api<{ id: number; model: string }[]>(
                        `/device-catalog/devices?${new URLSearchParams({
                          brand: fixBrand, type: item.device_type || 'phone',
                          ...(query.trim() ? { q: query.trim() } : {}), limit: '60',
                        })}`,
                      );
                      return rows2.map((r) => ({ value: r.model }));
                    }}
                    onPick={(v) => { setFixModel(v); setDevicePickerOpen(false); }}
                    onClose={() => setDevicePickerOpen(false)}
                  />
                  <ActionRow>
                    <Action
                      label="إضافة للكتالوج بهذا الاسم"
                      tone="primary"
                      busy={decideDevice.isPending}
                      confirm={{ title: 'إضافة للكتالوج؟', body: `${fixBrand} ${fixModel}` }}
                      onPress={() => decideDevice.mutate({
                        id: item.id, action: 'approve',
                        body: { brand: fixBrand, model: fixModel },
                      })}
                    />
                    {item.listing_id ? (
                      <Action
                        label="تعديل الإعلان بهذا الجهاز"
                        busy={fixListing.isPending}
                        confirm={{
                          title: 'تعديل الإعلان؟',
                          body: `الإعلان #${item.listing_id} يصبح ${fixBrand} ${fixModel}، ويُرفض الاقتراح.`,
                        }}
                        onPress={() => fixListing.mutate({ sug: item, brand: fixBrand, model: fixModel })}
                      />
                    ) : null}
                    <Action label="إغلاق" onPress={() => setFixing(null)} />
                  </ActionRow>
                </View>
              ) : (
                <ActionRow>
                  {/* Approving writes a row into the live catalogue that every
                      seller then picks from, so it asks first. */}
                  <Action
                    label="إضافة للكتالوج"
                    tone="primary"
                    busy={decideDevice.isPending}
                    confirm={{ title: 'إضافة للكتالوج؟', body: `${item.brand} ${item.model}` }}
                    onPress={() => decideDevice.mutate({ id: item.id, action: 'approve' })}
                  />
                  <Action
                    label="تصحيح"
                    onPress={() => openFix(item)}
                  />
                  <Action
                    label="رفض"
                    tone="danger"
                    busy={decideDevice.isPending}
                    onPress={() => decideDevice.mutate({ id: item.id, action: 'reject' })}
                  />
                </ActionRow>
              )}
            </Card>
          )
        }
      />
    </View>
  );
}
