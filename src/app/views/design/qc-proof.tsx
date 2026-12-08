import type { Messages } from "../../messages/index.js";
import { QcHome, type CoCollectors, type DashboardRow, type Finding, type SampleTableData, type SkippedDay } from "../qc.js";
import type { SampleRow } from "../../listings.js";
import { DesignPage, Specimen } from "./shell.js";

/**
 * QC-state proofing: QcHome rendered from fixture data, one panel per state
 * — the component is a pure function of (messages, rows, the Samples table's rows, everSynced), so
 * every state is reachable without data gymnastics. This is also the
 * regression check for any change to the component library: the real page at
 * / runs through exactly this code path.
 */

/**
 * A fixture finding. Prose by default; the one rule whose detail is a taxon
 * passes `taxon` instead, and the difference is what the "a name, not a
 * machine value" panel below proofs (beeline-dys).
 */
const finding = (
  rule_name: string,
  details: string | null,
  severity: "blocking" | "warning",
  taxon?: { name: string; rank: string },
): Finding => ({
  rule_name,
  details,
  detail_taxon_name: taxon?.name ?? null,
  detail_taxon_rank: taxon?.rank ?? null,
  severity,
});

const row = (over: Partial<DashboardRow>): DashboardRow => ({
  sample_id: 1,
  inat_observation_id: 123456789n,
  observation_gone: false,
  observed_by_person: true,
  sample_number: "3",
  date_start: new Date("2026-07-14T12:00:00"),
  locality: "Corvallis",
  county: "BentonCo",
  state_province: "OR",
  latitude: 44.5646,
  longitude: -123.262,
  coordinate_uncertainty_m: 8,
  geoprivacy: null,
  taxon_geoprivacy: null,
  host_name: "Phacelia",
  host_rank: "genus",
  // Null by default, so an example that clears host_name reads as no host;
  // the one unnamed-host example supplies its own id (gh-250).
  host_taxon_id: null,
  specimen_count: 3,
  pending_count: 0,
  printing_count: 0,
  printed_count: 0,
  printed_at: null,
  findings: [],
  ...over,
});

/**
 * What the Samples table needs to draw a fixture's samples (beeline-kkzd): a listing row for each fixture row that
 * is a sample, with the fixture's own place, host and counts and everything else at a plain default.
 */
function sampleTableOf(rows: DashboardRow[]): SampleTableData {
  const samples: SampleRow[] = rows.flatMap((r) =>
    r.sample_id === null
      ? []
      : [
          {
            sample_id: r.sample_id,
            sample_number: r.sample_number ?? "",
            kind: "net",
            date_start: r.date_start,
            date_end: r.date_start,
            locality: r.locality,
            county: r.county,
            state_province: r.state_province,
            country: "USA",
            protocol: null,
            near_trap: false,
            trap_count: null,
            specimen_count: r.specimen_count ?? 0,
            specimen_total: r.specimen_count ?? 0,
            specimens_pending: 0,
            inat_observation_id: r.inat_observation_id,
            observation_gone: r.observation_gone,
            atlas_abbreviation: null,
            host_name: r.host_name,
            host_rank: r.host_rank,
            host_inat_taxon_id: r.host_taxon_id === null ? null : BigInt(r.host_taxon_id),
            host_name_taxon_id: null,
            host_current_name: null,
            host_family: null,
            host_common_name: null,
            latitude: r.latitude,
            longitude: r.longitude,
            coordinate_uncertainty_m: r.coordinate_uncertainty_m,
            elevation_m: null,
            location_source: null,
            geoprivacy: r.geoprivacy,
            taxon_geoprivacy: r.taxon_geoprivacy,
            location_withheld: false,
            blocking: r.findings.filter((f) => f.severity === "blocking").length,
            warning: r.findings.filter((f) => f.severity === "warning").length,
            mine: true,
            printed: r.printed_count > 0,
            labels_in_run: r.printing_count > 0,
            locality_choices: null,
            observed_locality: null,
            locality_set_by_other: false,
            // Entered here when there is no observation, so the table shows its Edit button.
            entered: r.inat_observation_id === null,
            entered_by_me: r.inat_observation_id === null,
            entered_settled: false,
          },
        ],
  );
  return {
    page: {
      rows: samples,
      total: samples.length,
      collectors: new Map(),
      programNames: new Map(),
      stages: new Map(),
      findings: new Map(),
    },
    atlases: [],
    programs: [],
    admin: false,
  };
}

const WAITING: DashboardRow[] = [
  row({ pending_count: 3 }),
  // Frozen into a run, and then on paper: still waiting on labels until mailed.
  row({ sample_id: 5, sample_number: "5", printing_count: 3 }),
  row({ sample_id: 6, sample_number: "6", printed_count: 3, printed_at: new Date("2026-07-20T18:00:00Z") }),
  row({ sample_id: 7, sample_number: "4", pending_count: 1, host_name: null, host_rank: null }),
  row({
    sample_id: 8,
    sample_number: "OBAS-00657",
    date_start: new Date("2026-06-02T12:00:00"),
    locality: "Finley NWR",
    inat_observation_id: null,
    specimen_count: 2140,
    pending_count: 2140,
  }),
];

/** Someone else's numbering, your sample too (beeline-77j). */
const SHARED: CoCollectors = new Map([
  [6, ["Dan O’Loughlin"]],
  [7, ["Maggie Graham", "Henry Whitridge"]],
]);

const FIXTURES: Array<{
  label: string;
  rows: DashboardRow[];
  withOthers?: CoCollectors;
  everSynced: boolean;
  skipped?: SkippedDay[];
}> = [
  { label: "All clear, nothing waiting", rows: [], everSynced: true },
  { label: "All clear, samples waiting on labels", rows: WAITING, everSynced: true },
  {
    label: "A shared trap line: samples numbered under the other collector",
    rows: [row({ sample_id: 7, sample_number: "OBAS-00658", inat_observation_id: null, specimen_count: 96, pending_count: 96 })],
    withOthers: SHARED,
    everSynced: true,
  },
  { label: "All clear, never synced", rows: [], everSynced: false },
  {
    label: "One sample: a required field missing, iNat-backed",
    rows: [
      row({
        locality: null,
        findings: [finding("missing_required_field", "locality", "blocking")],
      }),
    ],
    everSynced: true,
  },
  {
    label: "Trap sample: no observation to fix",
    rows: [
      row({
        sample_id: 2,
        sample_number: "OBAS-00657",
        inat_observation_id: null,
        specimen_count: 2140,
        coordinate_uncertainty_m: 3200,
        findings: [finding("coordinate_uncertainty", "3200 m > 100 m", "blocking")],
      }),
    ],
    everSynced: true,
  },
  {
    label: "A placeholder: numbered, still at 0 specimens",
    rows: [
      row({
        sample_id: null,
        sample_number: "12",
        date_start: new Date("2026-08-30T12:00:00"),
        specimen_count: 0,
        host_name: null,
        host_rank: null,
      }),
    ],
    everSynced: true,
  },
  {
    // beeline-a04: in the project with the number left blank, count blank
    // too, and the number in the notes in the collector's own words.
    label: "An observation with its sample number left blank",
    rows: [
      row({
        sample_id: null,
        sample_number: null,
        date_start: new Date("2026-05-23T12:00:00"),
        specimen_count: null,
        notes: "1C red cuckoo",
      }),
      row({
        sample_id: null,
        sample_number: null,
        date_start: new Date("2026-05-23T12:00:00"),
        specimen_count: null,
        host_name: "Vicia villosa",
        host_rank: "species",
      }),
    ],
    everSynced: true,
  },
  {
    // beeline-virz: advisory, below the table, nothing blocked.
    label: "Skipped sample numbers",
    rows: [row({ pending_count: 3 })],
    skipped: [
      {
        collected_on: new Date("2026-06-10T12:00:00"),
        numbers: [3],
        observationsHref: "https://www.inaturalist.org/observations?user_id=example&on=2026-06-10&place_id=any&verifiable=any",
      },
      {
        collected_on: new Date("2026-06-02T12:00:00"),
        numbers: [2, 5, 6, 7],
        observationsHref: "https://www.inaturalist.org/observations?user_id=example&on=2026-06-02&place_id=any&verifiable=any",
      },
    ],
    everSynced: true,
  },
  {
    label: "A busy season: every column flagged somewhere",
    rows: [
      row({
        sample_id: 3,
        sample_number: "7",
        findings: [
          finding("duplicate_sample_number", "also sample 7 on 14 Jul 2026", "blocking"),
          finding("coordinate_uncertainty", "3200 m > 100 m", "blocking"),
        ],
        coordinate_uncertainty_m: 3200,
      }),
      row({
        sample_id: 4,
        sample_number: "8",
        locality: "5th St, Corvallis Oregon near the old mill by the river",
        findings: [
          finding("locality_format", "longer than 18 chars (55); contains comma", "blocking"),
        ],
      }),
      row({
        sample_id: 5,
        sample_number: "9",
        date_start: new Date("2026-06-02T12:00:00"),
        host_name: "Marchantia",
        findings: [
          finding("non_tracheophyte_host", null, "blocking", { name: "Marchantia", rank: "genus" }),
        ],
      }),
      row({
        sample_id: 6,
        sample_number: "10",
        date_start: new Date("2026-06-02T12:00:00"),
        latitude: null,
        longitude: null,
        coordinate_uncertainty_m: null,
        geoprivacy: "obscured",
        findings: [finding("obscured_no_true_coordinates", null, "blocking")],
      }),
      row({
        sample_id: 9,
        sample_number: "11",
        date_start: new Date("2026-06-02T12:00:00"),
        state_province: "Oregon",
        pending_count: 3,
        findings: [finding("place_unrecognised", "Oregon", "warning")],
      }),
      row({
        sample_id: null,
        sample_number: "13",
        date_start: new Date("2026-06-01T12:00:00"),
        specimen_count: 0,
        host_name: null,
        host_rank: null,
      }),
    ],
    withOthers: SHARED,
    everSynced: true,
  },
  {
    // A scientific name is set by rank, not by eye: Apis mellifera and Andrena
    // take italics, Insecta and Life do not, and `stateofmatter` is a rank
    // the store has never heard of and so renders upright — which is right.
    // All four came out of the same <code> before beeline-dys.
    label: "A host that is not a plant: the detail is a name, not a machine value",
    rows: [
      row({
        sample_id: 20,
        sample_number: "20",
        // Not Homo sapiens, which on iNaturalist is a user's flag and names no host (beeline-rfkj.11).
        host_name: "Apis mellifera",
        host_rank: "species",
        findings: [finding("non_tracheophyte_host", null, "blocking", { name: "Apis mellifera", rank: "species" })],
      }),
      row({
        sample_id: 21,
        sample_number: "21",
        host_name: "Andrena",
        host_rank: "genus",
        findings: [finding("non_tracheophyte_host", null, "blocking", { name: "Andrena", rank: "genus" })],
      }),
      row({
        sample_id: 22,
        sample_number: "22",
        host_name: "Insecta",
        host_rank: "class",
        findings: [finding("non_tracheophyte_host", null, "blocking", { name: "Insecta", rank: "class" })],
      }),
      row({
        sample_id: 23,
        sample_number: "23",
        host_name: "Life",
        host_rank: "stateofmatter",
        findings: [finding("non_tracheophyte_host", null, "blocking", { name: "Life", rank: "stateofmatter" })],
      }),
      // iNaturalist gave an id and no name: the rule falls back to prose,
      // which is still a machine value and still belongs in a <code>. The
      // host cell says which taxon, linked, rather than "none" (gh-250): a
      // observation with no identification, for a bee caught in flight, is never flagged.
      row({
        sample_id: 24,
        sample_number: "24",
        host_name: null,
        host_rank: null,
        host_taxon_id: 47126,
        findings: [finding("non_tracheophyte_host", "observation taxon 47126 is not a vascular plant", "blocking")],
      }),
    ],
    everSynced: true,
  },
];

export function QcProof({ m }: { m: Messages }) {
  return (
    <DesignPage
      current="/design/qc"
      title="QC states"
      lede="The dashboard rendered from fixture data, one panel per state it can be in. Each issue is a section with the Samples table of the samples that have it. Proof layout and copy here; the real page at / shows only your own samples."
    >
      {FIXTURES.map((state) => (
        <>
          <h2>{state.label}</h2>
          <Specimen>
            <QcHome m={m} rows={state.rows} sampleTable={sampleTableOf(state.rows)} withOthers={state.withOthers} everSynced={state.everSynced} skipped={state.skipped} />
          </Specimen>
        </>
      ))}
    </DesignPage>
  );
}
