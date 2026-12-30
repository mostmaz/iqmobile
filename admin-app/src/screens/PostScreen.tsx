// One post, in full, inside the admin app.
//
// Opened from a report, from الفحص, or from anywhere a post is mentioned. It
// is drawn here rather than handed to the marketplace app because the posts
// that most need looking at — held, deleted, expired — have no page there.
// For a live one there is still a button to see it as buyers do.

import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, Image, ScrollView, Modal, TouchableOpacity, RefreshControl, Linking, Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { theme, fonts, radius, iqd, deviceTitle } from '../theme';
import { api } from '../api/client';
import { ScreenHeader, Card, Action, ActionRow, ListState, Meta } from '../components/kit';
import { Fact, PersonCard, PostDate, ReportLine, SectionTitle, Tag, abs, type Person, type ReportRow } from '../components/moderation';
import { dateTimeOf } from '../lib/dates';
import {
  CONFIDENCE_AR, DEFECT_AR, LISTING_STATUS_AR, VERDICT_AR,
  conditionAr, conditionDetailRows, governorateAr, type Defect,
} from '../lib/labels';
import { Alert } from '../lib/alert';
import { useAppSize } from '../lib/layout';

const PUBLIC_PAGE = 'https://api.iqmobile.org/l/';

type PostData = {
  listing: {
    id: number; brand: string; model: string; storage: string | null; color: string | null;
    condition: string; battery_health: number | null; warranty_status: string | null;
    accessories: string[]; condition_details: Record<string, string>;
    asking_price: number; price_mode: string | null; price_on_request: number | null;
    governorate: string; city: string | null; description: string | null;
    status: string; review_hold: number; is_draft: number;
    contact_phone: string | null; contact_whatsapp: string | null; video_path: string | null;
    sold_at: number | null; created_at: number; updated_at: number; expires_at: number;
  };
  images: { id: number; image_path: string }[];
  seller: Person;
  inspection: {
    id: number; verdict: string; confidence: string; status: string;
    error: string | null; defects: Defect[]; created_at: number;
  } | null;
  chat_count: number;
  reports: Omit<ReportRow, 'target_kind' | 'target_id' | 'reporter_id'>[];
};

export default function PostScreen({ navigation, route }: any) {
  const insets = useSafeAreaInsets();
  const { width } = useAppSize();
  const qc = useQueryClient();
  const id = Number(route?.params?.id);
  // Set when opened from الفحص: the decision can be made here, with the whole
  // post in view, instead of going back to the card.
  const inspectionId: number | null = route?.params?.inspectionId ?? null;
  const [viewer, setViewer] = useState<number | null>(null);

  const { data, isLoading, isRefetching, refetch, isError, error } = useQuery({
    queryKey: ['admin-post', id],
    queryFn: () => api<PostData>(`/admin/listings/${id}`),
  });

  const decide = useMutation({
    mutationFn: (action: 'approve' | 'remove') =>
      api(`/admin/inspection/${inspectionId}/${action}`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['inspection'] });
      qc.invalidateQueries({ queryKey: ['work-queue'] });
      qc.invalidateQueries({ queryKey: ['admin-post', id] });
      navigation.goBack();
    },
    onError: () => Alert.alert('تعذّر التحديث', 'لم يُنفَّذ القرار.'),
  });

  const l = data?.listing;
  const images = data?.images || [];
  const live = !!l && ['active', 'reserved', 'sold'].includes(l.status) && !l.review_hold && !l.is_draft;
  const photo = Math.min(width * 0.62, 300);

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <ScreenHeader
        title={l ? deviceTitle(l.brand, l.model) : 'الإعلان'}
        subtitle={`إعلان #${id}`}
        onBack={() => navigation.goBack()}
      />
      {!data || !l ? (
        <ListState
          loading={isLoading}
          error={isError ? error : false}
          empty={!isLoading && !isError}
          emptyText="الإعلان غير موجود."
          onRetry={refetch}
        />
      ) : (
        <ScrollView
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: insets.bottom + 30 }}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={refetch} tintColor={theme.subtle} />}
        >
          {images.length ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
              {images.map((im, i) => (
                <TouchableOpacity
                  key={im.id}
                  activeOpacity={0.85}
                  onPress={() => setViewer(i)}
                  accessibilityRole="imagebutton"
                  accessibilityLabel={`الصورة ${i + 1} من ${images.length}`}
                >
                  <Image
                    source={{ uri: abs(im.image_path) }}
                    style={{ width: photo, height: photo, borderRadius: radius.lg, marginRight: 8, backgroundColor: theme.surfaceAlt }}
                    resizeMode="cover"
                  />
                </TouchableOpacity>
              ))}
            </ScrollView>
          ) : <Meta>لا صور في هذا الإعلان.</Meta>}

          <Card>
            <View style={{ flexDirection: 'row-reverse', alignItems: 'center', gap: 8 }}>
              <Tag
                text={l.review_hold ? 'محجوب للمراجعة' : LISTING_STATUS_AR[l.status] || l.status}
                tone={l.review_hold ? theme.warn : l.status === 'active' ? theme.ok : theme.faint}
              />
              <Text style={{ flex: 1, textAlign: 'left', fontSize: 17, fontWeight: '700', color: theme.accent }}>
                {l.price_on_request ? 'السعر عند الطلب' : `${iqd(l.asking_price)} د.ع`}
              </Text>
            </View>
            <PostDate ts={l.created_at} />
            <View style={{ marginTop: 8 }}>
              <Fact label="الحالة" value={conditionAr(l.condition)} />
              {l.storage ? <Fact label="الذاكرة" value={l.storage} /> : null}
              {l.color ? <Fact label="اللون" value={l.color} /> : null}
              {l.battery_health ? <Fact label="البطارية" value={`${l.battery_health}%`} /> : null}
              {l.warranty_status ? <Fact label="الضمان" value={l.warranty_status} /> : null}
              {conditionDetailRows(l.condition_details).map(([k, v]) => <Fact key={k} label={k} value={v} />)}
              {l.accessories?.length ? <Fact label="الملحقات" value={l.accessories.join('، ')} /> : null}
              {l.price_mode === 'negotiable' ? <Fact label="السعر" value="قابل للتفاوض" /> : null}
              <Fact label="المكان" value={[governorateAr(l.governorate), l.city].filter(Boolean).join(' · ')} />
              {l.contact_phone ? <Fact label="هاتف الإعلان" value={l.contact_phone} /> : null}
              {l.contact_whatsapp ? <Fact label="واتساب" value={l.contact_whatsapp} /> : null}
              <Fact label="محادثات" value={String(data.chat_count)} />
              <Fact label="تاريخ النشر" value={dateTimeOf(l.created_at)} />
              {l.updated_at !== l.created_at ? <Fact label="آخر تعديل" value={dateTimeOf(l.updated_at)} /> : null}
              {l.sold_at ? <Fact label="بيع" value={dateTimeOf(l.sold_at)} /> : null}
            </View>
          </Card>

          <Card>
            <Meta>الوصف</Meta>
            <Text selectable style={{
              fontFamily: fonts.ar, fontSize: 14, color: l.description ? theme.ink : theme.faint,
              textAlign: 'right', lineHeight: 23, marginTop: 4,
            }}>
              {l.description || 'لم يكتب البائع وصفاً.'}
            </Text>
          </Card>

          {data.inspection && data.inspection.status !== 'error' ? (
            <Card>
              <Meta>
                فحص الصور: {VERDICT_AR[data.inspection.verdict] || data.inspection.verdict}
                {' · '}ثقة {CONFIDENCE_AR[data.inspection.confidence] || data.inspection.confidence}
              </Meta>
              <DefectList defects={data.inspection.defects} />
            </Card>
          ) : null}

          {live || l.video_path ? (
            <View style={{ marginBottom: 10 }}>
              <ActionRow>
                {live ? (
                  <Action label="فتح في تطبيق iQ Mobile" tone="primary"
                    onPress={() => Linking.openURL(`${PUBLIC_PAGE}${l.id}`).catch(() => {})} />
                ) : null}
                {l.video_path ? (
                  <Action label="تشغيل الفيديو" onPress={() => Linking.openURL(abs(l.video_path!)).catch(() => {})} />
                ) : null}
              </ActionRow>
            </View>
          ) : null}

          <SectionTitle>البائع</SectionTitle>
          <PersonCard person={data.seller} role="صاحب الإعلان" onChanged={refetch} />

          {data.reports.length ? (
            <>
              <SectionTitle>بلاغات على هذا الإعلان ({data.reports.length})</SectionTitle>
              <Card>
                {data.reports.map((r) => (
                  <ReportLine
                    key={r.id}
                    report={{ ...r, target_kind: 'listing', target_id: l.id, reporter_id: 0 }}
                    onPress={() => navigation.push('ReportDetail', { id: r.id })}
                  />
                ))}
              </Card>
            </>
          ) : null}
        </ScrollView>
      )}

      {inspectionId && data ? (
        <View style={{
          paddingHorizontal: 16, paddingBottom: Math.max(insets.bottom, 12),
          backgroundColor: theme.surface, borderTopWidth: 1, borderColor: theme.line,
        }}>
          <ActionRow>
            <Action label="موافقة" tone="ok" busy={decide.isPending} onPress={() => decide.mutate('approve')} />
            <Action
              label="حذف الإعلان"
              tone="danger"
              busy={decide.isPending}
              confirm={{ title: 'حذف الإعلان؟', body: deviceTitle(l?.brand, l?.model) }}
              onPress={() => decide.mutate('remove')}
            />
          </ActionRow>
        </View>
      ) : null}

      <PhotoViewer paths={images.map((i) => i.image_path)} start={viewer} onClose={() => setViewer(null)} />
    </View>
  );
}

/** What the photo check saw, in words. */
export function DefectList({ defects }: { defects?: Defect[] }) {
  if (!defects?.length) return null;
  return (
    <>
      {defects.map((d, i) => (
        <Text key={i} style={{
          fontFamily: fonts.ar, fontSize: 12.5, color: theme.warn, textAlign: 'right', marginTop: 5, lineHeight: 20,
        }}>
          {DEFECT_AR[d.kind] || d.kind}{d.evidence ? `: ${d.evidence}` : ''}
        </Text>
      ))}
    </>
  );
}

/**
 * Full-screen photos, swiped. Pinch zoom comes from the browser button. In a
 * browser there are also arrows, on screen and on the keyboard: a mouse
 * cannot swipe.
 */
export function PhotoViewer({ paths, start, onClose }: {
  paths: string[]; start: number | null; onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { width, height } = useAppSize();
  const [page, setPage] = useState<number | null>(null);
  const scroller = useRef<ScrollView>(null);
  const at = page ?? start ?? 0;
  const close = () => { setPage(null); onClose(); };
  const web = Platform.OS === 'web';
  const go = (i: number, animated = true) => {
    if (i >= 0 && i < paths.length) scroller.current?.scrollTo({ x: i * width, animated });
  };

  useEffect(() => {
    if (!web || start === null) return;
    const onKey = (e: any) => {
      if (e.key === 'ArrowRight') go(at + 1);
      if (e.key === 'ArrowLeft') go(at - 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <Modal visible={start !== null} transparent={false} animationType="fade" onRequestClose={close} statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: '#000' }}>
        <ScrollView
          ref={scroller}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          contentOffset={{ x: (start ?? 0) * width, y: 0 }}
          onMomentumScrollEnd={(e) => setPage(Math.round(e.nativeEvent.contentOffset.x / width))}
          // The browser knows neither contentOffset nor momentum events: it is
          // moved to the first photo once laid out, and follows plain scrolling.
          onLayout={web ? () => go(start ?? 0, false) : undefined}
          onScroll={web ? (e) => setPage(Math.round(e.nativeEvent.contentOffset.x / width)) : undefined}
          scrollEventThrottle={16}
        >
          {paths.map((p, i) => (
            <Image key={i} source={{ uri: abs(p) }} style={{ width, height }} resizeMode="contain" />
          ))}
        </ScrollView>
        <View style={{
          position: 'absolute', left: 0, right: 0, top: insets.top + 6, paddingHorizontal: 14,
          flexDirection: 'row-reverse', alignItems: 'center', justifyContent: 'space-between',
        }}>
          <ViewerButton label="إغلاق" onPress={close} />
          <Text style={{ color: '#fff', fontSize: 13 }}>{at + 1} / {paths.length}</Text>
          <ViewerButton label="تكبير" onPress={() => paths[at] && Linking.openURL(abs(paths[at])).catch(() => {})} />
        </View>
        {web && paths.length > 1 ? (
          <View style={{
            position: 'absolute', left: 14, right: 14, bottom: insets.bottom + 18,
            flexDirection: 'row', justifyContent: 'space-between',
          }}>
            <ViewerButton label="‹" name="الصورة السابقة" onPress={() => go(at - 1)} />
            <ViewerButton label="›" name="الصورة التالية" onPress={() => go(at + 1)} />
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

function ViewerButton({ label, name, onPress }: { label: string; name?: string; onPress: () => void }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={name}
      hitSlop={8}
      style={{ paddingHorizontal: 16, paddingVertical: 9, borderRadius: radius.pill, backgroundColor: 'rgba(40,40,46,0.9)' }}
    >
      <Text style={{ fontFamily: fonts.arBold, fontSize: 13, color: '#fff' }}>{label}</Text>
    </TouchableOpacity>
  );
}
