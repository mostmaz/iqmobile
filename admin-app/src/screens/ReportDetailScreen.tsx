// One report, with everything needed to decide it.
//
// Top to bottom in the order the decision is made: why it was reported, what
// was reported (open it in full from here), who is accused, who is accusing,
// and what else has been reported about them. The decision itself sits in a
// fixed bar so it is never off screen.

import React from 'react';
import { View, Text, ScrollView, RefreshControl } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { theme, fonts, deviceTitle } from '../theme';
import { api } from '../api/client';
import { ScreenHeader, Card, Action, ActionRow, ListState, Meta } from '../components/kit';
import {
  PersonCard, PostStrip, ReportLine, SectionTitle, Tag, type Person, type Post, type ReportRow,
} from '../components/moderation';
import { Bubble } from './ChatThreadScreen';
import { dateTimeOf, timeAgo } from '../lib/dates';
import { REASON_AR, REASON_CHECK_AR, REPORT_STATUS_AR } from '../lib/labels';
import { Alert } from '../lib/alert';

type Detail = {
  report: ReportRow;
  listing: Post | null;
  chat: {
    id: number; buyer_id: number; seller_id: number; message_count: number;
    last_messages: { id: number; sender_id: number; body: string | null; image_path: string | null; created_at: number }[];
  } | null;
  accused: Person | null;
  reporter: Person;
  same_target: ReportRow[];
  against: ReportRow[];
};

const SAME_TARGET_AR: Record<string, string> = {
  listing: 'الإعلان نفسه', chat: 'المحادثة نفسها', user: 'المستخدم نفسه',
};
const STATUS_TONE: Record<string, string> = { open: theme.urgent, reviewed: theme.ok, dismissed: theme.faint };

export default function ReportDetailScreen({ navigation, route }: any) {
  const insets = useSafeAreaInsets();
  const qc = useQueryClient();
  const id = Number(route?.params?.id);

  const { data, isLoading, isRefetching, refetch, isError, error } = useQuery({
    queryKey: ['admin-report', id],
    queryFn: () => api<Detail>(`/admin/reports/${id}`),
  });

  const invalidate = () => {
    for (const key of ['admin-report', 'admin-reports', 'admin-post', 'admin-listings', 'work-queue']) {
      qc.invalidateQueries({ queryKey: [key] });
    }
  };

  const resolve = useMutation({
    mutationFn: (status: 'reviewed' | 'dismissed' | 'open') =>
      api(`/admin/reports/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
    onSuccess: (_r, status) => { invalidate(); if (status !== 'open') navigation.goBack(); },
    onError: () => Alert.alert('تعذّر التحديث', 'لم يتم تحديث البلاغ.'),
  });

  // Post first, report second: a failed close leaves an open report, which is
  // recoverable; a closed report over a live post is not.
  const removePost = useMutation({
    mutationFn: async (listingId: number) => {
      await api(`/admin/listings/${listingId}/remove`, { method: 'PATCH' });
      await api(`/admin/reports/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'reviewed' }) });
    },
    onSuccess: () => { invalidate(); navigation.goBack(); },
    onError: () => { invalidate(); Alert.alert('لم يكتمل الحذف', 'راجع حالة الإعلان والبلاغ ثم حاول مجدداً.'); },
  });

  const busy = resolve.isPending || removePost.isPending;
  const r = data?.report;
  const post = data?.listing;
  // On a chat report the post is only the accused's to lose if it is theirs.
  const canRemove = !!post && (post.status !== 'removed' || !!post.ban_hidden_status)
    && (r?.target_kind === 'listing' || post.seller_id === data?.accused?.id);
  const openReport = (x: ReportRow) => navigation.push('ReportDetail', { id: x.id });

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <ScreenHeader
        title={`بلاغ #${id}`}
        subtitle={r ? `${dateTimeOf(r.created_at)} · ${timeAgo(r.created_at)}` : undefined}
        onBack={() => navigation.goBack()}
        right={r ? <Tag text={REPORT_STATUS_AR[r.status] || r.status} tone={STATUS_TONE[r.status] || theme.faint} /> : null}
      />
      {!data || !r ? (
        <ListState loading={isLoading} error={isError ? error : false}
          empty={!isLoading && !isError} emptyText="البلاغ غير موجود." onRetry={refetch} />
      ) : (
        <ScrollView
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24 }}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={theme.subtle} />}
        >
          <SectionTitle>سبب البلاغ</SectionTitle>
          <Card>
            <Text style={{ fontFamily: fonts.arBold, fontSize: 19, color: theme.danger, textAlign: 'right' }}>
              {REASON_AR[r.reason] || r.reason}
            </Text>
            <Text selectable style={{
              fontFamily: fonts.ar, fontSize: 13.5, color: r.detail ? theme.ink : theme.subtle,
              textAlign: 'right', lineHeight: 22, marginTop: 5,
            }}>
              {r.detail || 'اختار المبلّغ السبب من القائمة ولم يكتب تفاصيل.'}
            </Text>
            {REASON_CHECK_AR[r.reason] ? (
              <Text style={{ fontFamily: fonts.ar, fontSize: 12.5, color: theme.warn, textAlign: 'right', lineHeight: 20, marginTop: 8 }}>
                {REASON_CHECK_AR[r.reason]}
              </Text>
            ) : null}
          </Card>

          {r.target_kind === 'chat' ? (
            <>
              <SectionTitle>المحادثة المُبلَّغ عنها</SectionTitle>
              {data.chat ? (
                <Card>
                  <Meta>آخر الرسائل من {data.chat.message_count}</Meta>
                  <View style={{ gap: 6, marginTop: 8 }}>
                    {data.chat.last_messages.map((m) => (
                      <Bubble
                        key={m.id}
                        msg={m}
                        seller={m.sender_id === data.chat!.seller_id}
                        name={m.sender_id === data.accused?.id ? data.accused.name
                          : m.sender_id === data.reporter.id ? data.reporter.name
                            : m.sender_id === data.chat!.seller_id ? 'البائع' : 'المشتري'}
                      />
                    ))}
                  </View>
                  <ActionRow>
                    <Action label="فتح المحادثة كاملة" tone="primary"
                      onPress={() => navigation.push('ChatThread', { id: data.chat!.id })} />
                  </ActionRow>
                </Card>
              ) : <Card><Meta>المحادثة #{r.target_id} محذوفة.</Meta></Card>}
            </>
          ) : null}

          {post ? (
            <>
              <SectionTitle>{r.target_kind === 'listing' ? 'الإعلان المُبلَّغ عنه' : 'الإعلان موضوع المحادثة'}</SectionTitle>
              <Card>
                <PostStrip post={post} onPress={() => navigation.push('Post', { id: post.id })} />
                <ActionRow>
                  <Action label="فتح الإعلان كاملاً" tone={r.target_kind === 'listing' ? 'primary' : 'neutral'}
                    onPress={() => navigation.push('Post', { id: post.id })} />
                </ActionRow>
              </Card>
            </>
          ) : r.target_kind === 'listing' ? (
            <Card><Meta>الإعلان #{r.target_id} غير موجود (ربما حُذف).</Meta></Card>
          ) : null}

          {data.accused ? (
            <>
              <SectionTitle>المُبلَّغ عنه</SectionTitle>
              <PersonCard
                person={data.accused}
                role={r.target_kind === 'listing' ? 'صاحب الإعلان'
                  : data.chat ? (data.accused.id === data.chat.seller_id ? 'البائع' : 'المشتري') : 'المستخدم'}
                onChanged={invalidate}
              />
            </>
          ) : null}

          <SectionTitle>صاحب البلاغ</SectionTitle>
          <PersonCard person={data.reporter} role="قدّم هذا البلاغ" onChanged={invalidate} />

          {data.same_target.length ? (
            <>
              <SectionTitle>بلاغات أخرى على {SAME_TARGET_AR[r.target_kind] || r.target_kind} ({data.same_target.length})</SectionTitle>
              <Card>{data.same_target.map((x) => <ReportLine key={x.id} report={x} onPress={() => openReport(x)} />)}</Card>
            </>
          ) : null}
          {data.against.length ? (
            <>
              <SectionTitle>بلاغات أخرى ضد {data.accused?.name || 'المستخدم'} ({data.against.length})</SectionTitle>
              <Card>{data.against.map((x) => <ReportLine key={x.id} report={x} onPress={() => openReport(x)} />)}</Card>
            </>
          ) : null}
        </ScrollView>
      )}

      {r ? (
        <View style={{
          paddingHorizontal: 16, paddingBottom: Math.max(insets.bottom, 12),
          backgroundColor: theme.surface, borderTopWidth: 1, borderColor: theme.line,
        }}>
          <ActionRow>
            {canRemove ? (
              <Action
                label="حذف الإعلان"
                tone="danger"
                busy={busy}
                confirm={{ title: 'حذف الإعلان؟', body: `يُحذف ${deviceTitle(post!.brand, post!.model)} ويُغلق البلاغ.` }}
                onPress={() => removePost.mutate(post!.id)}
              />
            ) : null}
            {r.status === 'open' ? (
              <>
                <Action label="تمت المراجعة" tone="primary" busy={busy} onPress={() => resolve.mutate('reviewed')} />
                <Action label="تجاهل" busy={busy} onPress={() => resolve.mutate('dismissed')} />
              </>
            ) : (
              <Action label="إعادة فتح البلاغ" busy={busy} onPress={() => resolve.mutate('open')} />
            )}
          </ActionRow>
        </View>
      ) : null}
    </View>
  );
}
