// Dialogs. Import Alert from here, never from 'react-native': the browser
// build's own Alert is an empty function, so a confirm written against it
// makes «حذف» do nothing at all, silently.
//
// .tsx with no JSX in it on purpose: Metro tries every .ts name before any
// .tsx one, so as alert.ts this file would win over alert.web.tsx.
export { Alert } from 'react-native';

/** The phone draws its own dialogs; only the browser needs a host. */
export function AlertHost() { return null; }
