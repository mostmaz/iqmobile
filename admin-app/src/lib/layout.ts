import { Platform, useWindowDimensions } from 'react-native';

/**
 * The browser build is a phone-width column in the middle of the window
 * (public/index.html draws it). Anything sized from the screen has to use the
 * column's width, or one photo is as wide as the monitor.
 */
export const WEB_COLUMN = 480;

export function useAppSize(): { width: number; height: number } {
  const { width, height } = useWindowDimensions();
  return { width: Platform.OS === 'web' ? Math.min(width, WEB_COLUMN) : width, height };
}
