-- Cameras also cover the living room, den (study) and kitchen; passages are covered by the corridor rule.
UPDATE "estimation_rules" SET "room_types" = (SELECT array_agg(DISTINCT x) FROM unnest("room_types" || ARRAY['LOBBY','LIVING','STUDY','KITCHEN']::text[]) AS x)
WHERE "system" = 'CCTV' AND "component" = 'IP dome camera' AND "basis" = 'ROOM';
--> statement-breakpoint
-- No cameras or detectors in toilets / bathrooms
UPDATE "estimation_rules" SET "room_types" = array_remove("room_types", 'TOILET')
WHERE ("system" = 'CCTV' OR ("system" = 'FA' AND "component" ILIKE '%detector%')) AND 'TOILET' = ANY("room_types");
