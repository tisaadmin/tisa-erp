/**
 * Quote generator settings, kept in the ERP (Settings → Quote Generator) and stored on company_settings.generator_config:
 * defaults for new takeoffs, the systems offered, room types with their typical areas, and the proposal's wording.
 * Anything not saved falls back to the defaults below.
 */
import { z } from 'zod';
import { getCompany } from './company';
import { GENERATOR_SYSTEMS, PROJECT_TYPES, REGIONS, ROOM_TYPES, STANDARDS } from './estimation';

export type SystemText = { lead: string; points: string[] };
export type GeneratorConfig = {
  defaults?: { projectType?: string; region?: string; designStandard?: string; layout?: 'landscape' | 'portrait'; usdRate?: number | null; validityDays?: number; byFloor?: boolean };
  /** system codes offered on the takeoff screen; empty = all 15 */
  systems?: string[];
  roomTypes?: { value: string; label: string; area: number }[];
  proposal?: { tagline?: string; closing?: string; systemText?: Record<string, SystemText>; assumptions?: string[]; exclusions?: string[] };
};

/** What each system is about, for the cover letter and the design considerations page. {standard} becomes the design standard. */
export const DEFAULT_SYSTEM_TEXT: Record<string, SystemText> = {
  CCTV: { lead: 'IP cameras with H.265 compression keep detail high and storage low, recorded centrally with remote viewing.', points: [
    'Cameras cover every entry, exit, lobby and circulation route, with outdoor bullets on the perimeter.',
    'Recording sized for about 30 days at 4 MP with H.265, on surveillance-grade drives.',
    'PoE cameras home-run to the network rack, so one cable carries power and video.',
  ] },
  FA: { lead: 'An addressable fire alarm system reports the exact location of every device to one panel.', points: [
    'Detector spacing to {standard}: smoke detection in rooms and escape routes, heat detection in kitchens, plant and parking.',
    'Manual call points at every exit, and sounder-strobes so the alarm is heard and seen on every floor.',
    'Loop wiring in fire-survival cable so the system keeps working during a fire.',
  ] },
  PA: { lead: 'Zoned public address for announcements, background music and voice evacuation.', points: [
    'Ceiling speakers spaced for even sound in every occupied area, horn speakers outdoors and in parking.',
    'Amplifiers sized with spare capacity, and a paging microphone at the security or reception desk.',
    'Can be linked to the fire alarm for automatic evacuation messages.',
  ] },
  ACS: { lead: 'Card access on entries and sensitive rooms, managed from one software.', points: [
    'Readers, electromagnetic locks and exit switches on every controlled door.',
    'Two-door controllers on the network, with audit trails and time zones in the software.',
    'Doors release automatically on a fire alarm.',
  ] },
  PDN: { lead: 'CAT6 structured cabling is the one backbone that every IP system rides on.', points: [
    'Data outlets in every room that needs them, plus one for each camera, access point and phone.',
    'Home-run cabling to patch panels in floor racks, with a main rack for the core equipment.',
    'Every outlet labelled and tested before handover.',
  ] },
  NET: { lead: 'A managed network with PoE switching, Wi-Fi and a firewall, separated by function.', points: [
    'Wi-Fi access points placed for coverage in every occupied area, indoor and outdoor.',
    'PoE access switches power cameras, access points and phones from the rack.',
    'A core switch and firewall with separate networks for family, guests, cameras and building systems.',
  ] },
  BMS: { lead: 'A building management system to monitor and control HVAC and plant from one screen.', points: [
    'DDC controllers in plant and electrical rooms, with room sensors where comfort matters.',
    'Points finalised from the HVAC and MEP equipment schedules.',
    'Open protocols (BACnet / Modbus) for integration with other systems.',
  ] },
  PHY: { lead: 'Physical security measures matched to the risk at each entry point.', points: [
    'Vehicle and pedestrian control at the site entries.',
    'Devices selected for the site’s risk level and local regulations.',
    'Integrated with CCTV and access control for one view of each event.',
  ] },
  TEL: { lead: 'An IP-PBX with IP phones for intercom, room-to-room and outside calls.', points: [
    'IP phones in every room that needs one, powered from the PoE switches.',
    'SIP trunk ready for outside lines, with voicemail and call groups.',
    'Door stations and intercoms can join the same system.',
  ] },
  AV: { lead: 'Audio-visual systems for meetings, presentations and entertainment.', points: [
    'Displays and conferencing bars sized to each meeting room.',
    'Home theatre with projection and surround sound where planned.',
    'One-touch control and cable management for a clean finish.',
  ] },
  LC: { lead: 'Lighting control with scenes, dimming and occupancy sensing.', points: [
    'Keypads in each main room for scenes, with dimming modules on the circuits.',
    'Occupancy sensors in toilets, corridors and stores to save energy.',
    'A gateway for app control and integration with other systems.',
  ] },
  FF: { lead: 'Sprinkler protection, hose reels and extinguishers to the applicable standard.', points: [
    'Sprinkler spacing to {standard}, light hazard in occupied rooms and ordinary hazard in kitchens, plant and parking.',
    'A hose reel on every floor and portable extinguishers spread across each floor.',
    'Final hydraulic design and pump sizing follow the approved drawings.',
  ] },
  GSS: { lead: 'Clean-agent gas suppression for server, UPS and electrical rooms.', points: [
    'One system per protected room, sized from the room’s volume.',
    'Safe for people and equipment, leaving no residue.',
    'Detection, release and abort controls linked to the fire alarm.',
  ] },
  WLD: { lead: 'Water leak detection under raised floors and around plant.', points: [
    'Sensing cable around the areas at risk, with a controller in each protected room.',
    'Alarms show the leak location and can be sent to the BMS.',
    'Early warning before water reaches equipment.',
  ] },
  RRS: { lead: 'Ultrasonic rodent repellent to protect cabling and equipment.', points: [
    'Transducers spaced to cover each protected room.',
    'Controllers monitor every transducer.',
    'Chemical-free, so it is safe in occupied and technical areas.',
  ] },
};

export const DEFAULT_EXCLUSIONS = [
  'Civil work, core cutting, false-ceiling opening and making good.', 'Raw power points, earthing and electrical work up to each device.',
  'Scaffolding and access equipment for work above 4 m.', 'Statutory approvals and authority fees.', 'Internet connectivity and service provider charges.',
  'Anything not listed in the bill of quantities.',
];
export const DEFAULT_TAGLINE = 'Integrated ELV  •  Security  •  Networks  •  Automation';
export const DEFAULT_CLOSING = 'We would welcome the opportunity to walk you through this proposal, and to schedule a site survey to finalise device positions before execution.';

export async function generatorConfig() {
  const c = ((await getCompany()).generatorConfig ?? {}) as GeneratorConfig;
  const d = c.defaults ?? {};
  const p = c.proposal ?? {};
  return {
    defaults: {
      projectType: d.projectType ?? 'VILLA', region: d.region ?? 'INDIA', designStandard: d.designStandard ?? 'EN54',
      layout: d.layout ?? ('landscape' as 'landscape' | 'portrait'), usdRate: d.usdRate ?? null, validityDays: d.validityDays ?? 30, byFloor: d.byFloor ?? false,
    },
    systems: c.systems?.length ? c.systems : GENERATOR_SYSTEMS.map((s) => s.code),
    roomTypes: c.roomTypes?.length ? c.roomTypes : ROOM_TYPES.map((r) => ({ ...r })),
    proposal: {
      tagline: p.tagline ?? DEFAULT_TAGLINE,
      closing: p.closing ?? DEFAULT_CLOSING,
      systemText: Object.fromEntries(GENERATOR_SYSTEMS.map((s) => [s.code, p.systemText?.[s.code] ?? DEFAULT_SYSTEM_TEXT[s.code]])) as Record<string, SystemText>,
      assumptions: p.assumptions ?? [],
      exclusions: p.exclusions ?? DEFAULT_EXCLUSIONS,
    },
  };
}
export type FullGeneratorConfig = Awaited<ReturnType<typeof generatorConfig>>;

const line = z.string().trim().min(1).max(500);
export const generatorConfigSchema = z.object({
  defaults: z.object({
    projectType: z.enum(PROJECT_TYPES.map((p) => p.value) as [string, ...string[]]),
    region: z.enum(REGIONS.map((r) => r.value) as [string, ...string[]]),
    designStandard: z.enum(STANDARDS.map((s) => s.value) as [string, ...string[]]),
    layout: z.enum(['landscape', 'portrait']),
    usdRate: z.coerce.number().positive().max(100000).nullable().default(null),
    validityDays: z.coerce.number().int().min(1).max(365).default(30),
    byFloor: z.boolean().default(false),
  }),
  systems: z.array(z.enum(GENERATOR_SYSTEMS.map((s) => s.code) as [string, ...string[]])).min(1, 'Offer at least one system'),
  roomTypes: z.array(z.object({
    value: z.string().trim().max(40).default(''), label: z.string().trim().min(1, 'Every room type needs a name').max(80), area: z.coerce.number().positive('Typical area must be above 0').max(100000),
  })).min(1, 'Keep at least one room type'),
  proposal: z.object({
    tagline: z.string().trim().max(200).default(''),
    closing: z.string().trim().max(2000).default(''),
    systemText: z.record(z.string(), z.object({ lead: z.string().trim().max(1000), points: z.array(line).max(8) })),
    assumptions: z.array(line).max(20).default([]),
    exclusions: z.array(line).max(30).default([]),
  }),
});
