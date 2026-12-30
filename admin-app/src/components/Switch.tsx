import React from 'react';
import { Platform, Switch as RNSwitch, type SwitchProps } from 'react-native';

/** The browser ignores thumbColor while a switch is on and draws it teal. */
export function Switch(props: SwitchProps) {
  const web = Platform.OS === 'web' ? { activeThumbColor: props.thumbColor } : null;
  return <RNSwitch {...props} {...(web as object)} />;
}
