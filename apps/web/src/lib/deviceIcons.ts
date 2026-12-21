/**
 * Device symbols for layout drawings (the same file is in apps/web/src/lib/deviceIcons.ts; keep the two in step).
 * Each symbol is drawn in a 24 × 24 box, inside a round badge, as SVG path data: strokes in the system's colour,
 * and parts marked fill drawn solid. The same paths draw in the browser (SVG) and in the proposal PDF (PDFKit).
 */
export type DeviceIcon = { key: string; label: string; parts: { d: string; fill?: boolean }[] };

const ICONS: (DeviceIcon & { match: RegExp; system?: string })[] = [
  { key: 'bullet', label: 'Bullet camera', match: /bullet/i, parts: [{ d: 'M5 8.5 H14.5 L18.5 10.3 V13.7 L14.5 15.5 H5 Z' }, { d: 'M9 15.5 V18.5 M6.5 18.5 H11.5' }, { d: 'M15.6 12 A1 1 0 1 0 17.6 12 A1 1 0 1 0 15.6 12 Z', fill: true }] },
  { key: 'dome', label: 'Dome camera', match: /dome|ptz|turret|camera/i, parts: [{ d: 'M6 15 H18 V17 H6 Z', fill: true }, { d: 'M7.5 15 A4.5 4.5 0 0 1 16.5 15' }, { d: 'M10.8 13 A1.2 1.2 0 1 0 13.2 13 A1.2 1.2 0 1 0 10.8 13 Z', fill: true }, { d: 'M9 8 H15' }] },
  { key: 'smoke', label: 'Smoke detector', match: /smoke/i, parts: [{ d: 'M15 8.6 C14 7.2 9.6 7 9.6 9.6 C9.6 12 14.6 11.7 14.6 14.4 C14.6 17.1 10.1 16.9 9 15.4' }] },
  { key: 'heat', label: 'Heat detector', match: /heat/i, parts: [{ d: 'M9 7.5 V16.5 M15 7.5 V16.5 M9 12 H15' }] },
  { key: 'mcp', label: 'Manual call point', match: /call\s*point|\bmcp\b|break\s*glass/i, parts: [{ d: 'M7 7 H17 V17 H7 Z' }, { d: 'M9.6 12 A2.4 2.4 0 1 0 14.4 12 A2.4 2.4 0 1 0 9.6 12 Z', fill: true }] },
  { key: 'sounder', label: 'Sounder', match: /sounder|hooter|strobe|\bbell\b/i, parts: [{ d: 'M8 15.5 V11.5 A4 4 0 0 1 16 11.5 V15.5 Z' }, { d: 'M6.5 15.5 H17.5 M10.8 17.8 H13.2' }, { d: 'M17.6 7.6 L19.2 6 M6.4 7.6 L4.8 6 M12 5.2 V3.8' }] },
  { key: 'panel', label: 'Fire alarm panel', match: /panel|facp/i, system: 'FA', parts: [{ d: 'M6 6 H18 V18 H6 Z' }, { d: 'M8 8.2 H16 V10.6 H8 Z', fill: true }, { d: 'M8.4 13.2 H9.8 M11.3 13.2 H12.7 M14.2 13.2 H15.6 M8.4 15.8 H15.6' }] },
  { key: 'nvr', label: 'NVR', match: /\bnvr\b|video\s*recorder|\bdvr\b/i, parts: [{ d: 'M4.5 9 H19.5 V15 H4.5 Z' }, { d: 'M6.8 12 H11' }, { d: 'M14.3 11.3 H15.7 V12.7 H14.3 Z M16.8 11.3 H18.2 V12.7 H16.8 Z', fill: true }, { d: 'M6.5 15 V16.5 M17.5 15 V16.5' }] },
  { key: 'phone', label: 'Telephone point', match: /phone|telephone|\btel\b|intercom/i, parts: [{ d: 'M8.4 6.3 L10.2 8.9 L9.1 10.4 C9.9 12.1 11.4 13.8 13.4 14.9 L15 13.8 L17.7 15.6 C17.4 17.2 16 18.1 14.5 17.7 C10.6 16.6 7.4 13.4 6.3 9.5 C5.9 8 6.8 6.6 8.4 6.3 Z', fill: true }] },
  { key: 'data', label: 'Data point', match: /data\s*(outlet|point)|information\s*outlet|\brj45\b|\bi\/o\b/i, parts: [{ d: 'M12 6 L18.5 17.5 H5.5 Z' }, { d: 'M10.3 12.4 H13.7 V15.4 H10.3 Z', fill: true }] },
  { key: 'wifi', label: 'Wi-Fi access point', match: /access\s*point|\bwap\b|wi-?fi|wireless/i, parts: [{ d: 'M5.8 10.4 A8.8 8.8 0 0 1 18.2 10.4 M8.3 13 A5.3 5.3 0 0 1 15.7 13' }, { d: 'M10.7 15.9 A1.3 1.3 0 1 0 13.3 15.9 A1.3 1.3 0 1 0 10.7 15.9 Z', fill: true }] },
  { key: 'horn', label: 'Horn speaker', match: /horn/i, parts: [{ d: 'M5.5 10.3 H8 L16.5 6.5 V17.5 L8 13.7 H5.5 Z' }, { d: 'M18.5 9.5 V14.5' }] },
  { key: 'speaker', label: 'Ceiling speaker', match: /speaker/i, parts: [{ d: 'M6 10 H8.6 L12.6 7 V17 L8.6 14 H6 Z', fill: true }, { d: 'M14.6 10 A2.6 2.6 0 0 1 14.6 14 M16.4 8.2 A5.2 5.2 0 0 1 16.4 15.8' }] },
];

/** The symbol for a device, from its name (and system); null when there is none (it is shown as a numbered dot). */
export function deviceIcon(system: string, component: string): DeviceIcon | null {
  const hit = ICONS.find((i) => i.match.test(component) && (!i.system || i.system === system));
  return hit ? { key: hit.key, label: hit.label, parts: hit.parts } : null;
}
