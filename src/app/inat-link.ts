/**
 * Where an iNaturalist observation can be read on iNaturalist itself. Every page that links to an observation builds
 * the address here (as `ecdysisRecordUrl` does for Ecdysis), so a change of address is made once.
 */
export function inatObservationUrl(observationId: number | bigint | string): string {
  return `https://www.inaturalist.org/observations/${observationId}`;
}
