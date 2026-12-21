/** Writes a small ASCII DXF (millimetres) for tests: rooms as closed polylines with labels, and a camera block placed several times. */
type Room = { label: string; x: number; y: number; w: number; h: number };
const pair = (code: number, v: string | number) => `${code}\n${v}\n`;
const poly = (r: Room) => pair(0, 'LWPOLYLINE') + pair(8, 'A-WALL') + pair(90, 4) + pair(70, 1)
  + [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]].map(([x, y]) => pair(10, x) + pair(20, y)).join('');
const text = (t: string, x: number, y: number) => pair(0, 'TEXT') + pair(8, 'A-TEXT') + pair(10, x) + pair(20, y) + pair(30, 0) + pair(40, 200) + pair(1, t);
const insert = (name: string, x: number, y: number) => pair(0, 'INSERT') + pair(8, 'E-CCTV') + pair(2, name) + pair(10, x) + pair(20, y) + pair(30, 0);

export function sampleDxf(rooms: Room[], cameras: [number, number][]) {
  return pair(0, 'SECTION') + pair(2, 'HEADER') + pair(9, '$INSUNITS') + pair(70, 4) + pair(0, 'ENDSEC')
    + pair(0, 'SECTION') + pair(2, 'BLOCKS')
    + pair(0, 'BLOCK') + pair(8, '0') + pair(2, 'CCTV_DOME') + pair(70, 0) + pair(10, 0) + pair(20, 0) + pair(30, 0) + pair(3, 'CCTV_DOME')
    + pair(0, 'CIRCLE') + pair(8, '0') + pair(10, 0) + pair(20, 0) + pair(30, 0) + pair(40, 150)
    + pair(0, 'ENDBLK') + pair(8, '0')
    + pair(0, 'ENDSEC')
    + pair(0, 'SECTION') + pair(2, 'ENTITIES')
    + rooms.map((r) => poly(r) + text(r.label, r.x + r.w / 3, r.y + r.h / 2)).join('')
    + cameras.map(([x, y]) => insert('CCTV_DOME', x, y)).join('')
    + pair(0, 'ENDSEC') + pair(0, 'EOF');
}
