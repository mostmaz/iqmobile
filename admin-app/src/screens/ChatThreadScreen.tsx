// A reported chat, read in full.
//
// Read-only on purpose: ChatsScreen is where the store answers its own
// customers. Here the operator is reading someone else's conversation, and a
// reply box would send a message in the seller's name. It opens at the first
// message for the same reason: this is read, not answered.

import React, { useState } from 'react';
import { View, Text, FlatList, Image, TouchableOpacity } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { theme, fonts, radius } from '../theme';
import { api } from '../api/client';
import { ScreenHeader, ListState } from '../components/kit';
import { PersonCard, PostStrip, abs, type Person, type Post } from '../components/moderation';
import { PhotoViewer } from './PostScreen';
import { dateTimeOf } from '../lib/dates';
import { REASON_AR } from '../lib/labels';

type Msg = {
  id: number; sender_id: number; body: string | null; image_path: string | null; created_at: number;
};
type Party = Person & { role: 'buyer' | 'seller' };
type Thread = {
  chat: { id: number; buyer_id: number; seller_id: number };
  messages: Msg[];
  parties: Party[];
  listing: Post | null;
  reports: { id: number; reason: string; reporter_id: number; created_at: number }[];
};
type Row = { kind: 'msg'; msg: Msg } | { kind: 'report'; id: number; reason: string; by: string; at: number };

const ROLE_AR = { buyer: 'المشتري', seller: 'البائع' } as const;

export default function ChatThreadScreen({ navigation, route }: any) {
  const insets = useSafeAreaInsets();
  const qc = useQueryClient();
  const id = Number(route?.params?.id);
  const [people, setPeople] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['admin-chat', id],
    queryFn: () => api<Thread>(`/admin/chats/${id}/messages`),
  });

  const nameOf = (uid: number) => data?.parties.find((p) => p.id === uid)?.name || `#${uid}`;
  // Reports are placed among the messages by time, so it is plain what had
  // been said when each was filed.
  const rows: Row[] = React.useMemo(() => {
    if (!data) return [];
    const out: Row[] = data.messages.map((msg) => ({ kind: 'msg', msg }));
    for (const r of data.reports || []) {
      const row: Row = { kind: 'report', id: r.id, reason: r.reason, by: nameOf(r.reporter_id), at: r.created_at };
      const i = out.findIndex((x) => (x.kind === 'msg' ? x.msg.created_at : x.at) > r.created_at);
      if (i < 0) out.push(row); else out.splice(i, 0, row);
    }
    return out;
  }, [data]);

  const reporterIds = new Set((data?.reports || []).map((r) => r.reporter_id));

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <ScreenHeader
        title={`محادثة #${id}`}
        subtitle={data ? `${data.messages.length} رسالة` : undefined}
        onBack={() => navigation.goBack()}
      />
      {!data ? (
        <ListState loading={isLoading} error={isError ? error : false}
          empty={!isLoading && !isError} emptyText="المحادثة غير موجودة." onRetry={refetch} />
      ) : (
        <>
          <View style={{ paddingHorizontal: 16, paddingBottom: 8, borderBottomWidth: 1, borderColor: theme.line }}>
            <View style={{ flexDirection: 'row-reverse', gap: 8 }}>
              {data.parties.map((p) => (
                <TouchableOpacity
                  key={p.role}
                  onPress={() => setPeople((v) => !v)}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  style={{
                    flex: 1, padding: 9, borderRadius: radius.md, borderWidth: 1,
                    borderColor: p.suspended_at ? theme.danger : theme.line,
                    backgroundColor: p.role === 'seller' ? theme.accentSoft : theme.surface,
                  }}
                >
                  <Text style={{ fontFamily: fonts.ar, fontSize: 11, color: theme.subtle, textAlign: 'right' }}>
                    {ROLE_AR[p.role]}{reporterIds.has(p.id) ? ' · صاحب البلاغ' : ''}{p.suspended_at ? ' · محظور' : ''}
                  </Text>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.arBold, fontSize: 13.5, color: theme.ink, textAlign: 'right', marginTop: 2 }}>
                    {p.name || '—'}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <TouchableOpacity onPress={() => setPeople((v) => !v)} accessibilityRole="button" hitSlop={6} style={{ paddingTop: 9 }}>
              <Text style={{ fontFamily: fonts.arBold, fontSize: 12.5, color: theme.accent, textAlign: 'right' }}>
                {people ? 'العودة إلى الرسائل' : 'تفاصيل الطرفين والحظر'}
              </Text>
            </TouchableOpacity>
          </View>

          {people ? (
            // Keyed apart, or one list inherits the other's scroll position.
            <FlatList
              key="people"
              data={data.parties}
              keyExtractor={(p) => p.role}
              contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 24 }}
              renderItem={({ item: p }) => (
                <PersonCard
                  person={p}
                  role={`${ROLE_AR[p.role]}${reporterIds.has(p.id) ? ' · صاحب البلاغ' : ''}`}
                  onChanged={() => { refetch(); qc.invalidateQueries({ queryKey: ['admin-report'] }); }}
                />
              )}
            />
          ) : (
            <FlatList
              key="messages"
              data={rows}
              keyExtractor={(r) => (r.kind === 'msg' ? `m${r.msg.id}` : `r${r.id}`)}
              contentContainerStyle={{ padding: 14, gap: 7, paddingBottom: insets.bottom + 24 }}
              ListHeaderComponent={data.listing ? (
                <View style={{ marginBottom: 8 }}>
                  <PostStrip post={data.listing} onPress={() => navigation.push('Post', { id: data.listing!.id })} />
                </View>
              ) : null}
              ListEmptyComponent={<ListState empty emptyText="لا رسائل في هذه المحادثة." />}
              renderItem={({ item }) => item.kind === 'report' ? (
                <View style={{
                  paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.md, backgroundColor: theme.danger, marginVertical: 4,
                }}>
                  <Text style={{ fontFamily: fonts.arBold, fontSize: 11.5, color: '#fff', textAlign: 'center' }}>
                    بلاغ من {item.by}: {REASON_AR[item.reason] || item.reason} · {dateTimeOf(item.at)}
                  </Text>
                </View>
              ) : (
                <Bubble
                  msg={item.msg}
                  seller={item.msg.sender_id === data.chat.seller_id}
                  name={nameOf(item.msg.sender_id)}
                  onPhoto={setPhoto}
                />
              )}
            />
          )}
        </>
      )}
      <PhotoViewer paths={photo ? [photo] : []} start={photo ? 0 : null} onClose={() => setPhoto(null)} />
    </View>
  );
}

export function Bubble({ msg, seller, name, onPhoto }: {
  msg: Msg; seller: boolean; name: string; onPhoto?: (path: string) => void;
}) {
  return (
    // A set width, not maxWidth: a bubble sized to its text comes out a hair
    // narrow on Android, the last Arabic word wraps, and the wrapped line is
    // clipped with no ellipsis. «ما أشوف الجهاز» read as «ما أشوف».
    <View style={{
      alignSelf: seller ? 'flex-start' : 'flex-end', width: '84%',
      backgroundColor: seller ? theme.accentSoft : theme.surface,
      borderWidth: 1, borderColor: seller ? 'transparent' : theme.line,
      borderRadius: radius.lg, paddingHorizontal: 12, paddingVertical: 8,
    }}>
      {msg.image_path ? (
        <TouchableOpacity disabled={!onPhoto} activeOpacity={0.85} onPress={() => onPhoto?.(msg.image_path!)}>
          <Image
            source={{ uri: abs(msg.image_path) }}
            style={{ width: 190, height: 190, borderRadius: radius.md, backgroundColor: theme.surfaceAlt }}
          />
        </TouchableOpacity>
      ) : null}
      {msg.body ? (
        <Text selectable style={{ fontFamily: fonts.ar, fontSize: 14, color: theme.ink, textAlign: 'right', lineHeight: 22, marginTop: msg.image_path ? 6 : 0 }}>
          {msg.body}
        </Text>
      ) : null}
      <Text style={{ fontFamily: fonts.ar, fontSize: 10, color: theme.subtle, textAlign: 'right', marginTop: 3 }}>
        {name} · {dateTimeOf(msg.created_at)}
      </Text>
    </View>
  );
}
