// The browser's Alert: same call as React Native's, drawn by <AlertHost/>.
import React, { useEffect, useState } from 'react';
import { Modal, Text, TouchableOpacity, View } from 'react-native';
import { theme, fonts, radius } from '../theme';

type Button = { text?: string; style?: 'default' | 'cancel' | 'destructive'; onPress?: () => void };
type Dialog = { title: string; body?: string; buttons: Button[] };

let show: ((d: Dialog) => void) | null = null;

export const Alert = {
  alert(title: string, body?: string, buttons?: Button[]) {
    show?.({ title, body, buttons: buttons?.length ? buttons : [{ text: 'حسناً' }] });
  },
};

export function AlertHost() {
  const [queue, setQueue] = useState<Dialog[]>([]);
  useEffect(() => {
    show = (d) => setQueue((q) => [...q, d]);
    return () => { show = null; };
  }, []);

  const d = queue[0];
  // Mounted only while there is something to say: web modals stack in mount
  // order, so one that was always there would open underneath a screen's own.
  if (!d) return null;

  const close = (b?: Button) => { setQueue((q) => q.slice(1)); b?.onPress?.(); };
  const cancel = d.buttons.find((b) => b.style === 'cancel');

  return (
    <Modal transparent visible animationType="none" onRequestClose={() => close(cancel)}>
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 24 }}>
        <View
          role="alertdialog"
          aria-label={d.title}
          style={{
            backgroundColor: theme.surfaceAlt, borderRadius: radius.xl, padding: 20,
            borderWidth: 1, borderColor: theme.line,
          }}
        >
          <Text style={{ fontFamily: fonts.arBold, fontSize: 17, fontWeight: '700', color: theme.ink, textAlign: 'right' }}>
            {d.title}
          </Text>
          {d.body ? (
            <Text style={{ fontFamily: fonts.ar, fontSize: 14, color: theme.subtle, textAlign: 'right', marginTop: 8, lineHeight: 22 }}>
              {d.body}
            </Text>
          ) : null}
          <View style={{ flexDirection: 'row-reverse', gap: 8, marginTop: 20 }}>
            {/* The action first, then the way out: the order the row buttons use. */}
            {[...d.buttons].sort((a, b) => Number(a.style === 'cancel') - Number(b.style === 'cancel')).map((b, i) => {
              const quiet = b.style === 'cancel';
              return (
                <TouchableOpacity
                  key={i}
                  accessibilityRole="button"
                  onPress={() => close(b)}
                  style={{
                    flex: 1, paddingVertical: 12, paddingHorizontal: 6, borderRadius: radius.lg,
                    backgroundColor: quiet ? 'transparent' : b.style === 'destructive' ? theme.danger : theme.accent,
                    borderWidth: 1.5, borderColor: quiet ? theme.line : 'transparent',
                  }}
                >
                  <Text style={{ fontFamily: fonts.arBold, fontSize: 14, fontWeight: '700', color: quiet ? theme.subtle : '#fff', textAlign: 'center' }}>
                    {b.text || 'حسناً'}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      </View>
    </Modal>
  );
}
