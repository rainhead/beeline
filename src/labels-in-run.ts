/**
 * SQL for "a print run that has not printed holds this sample's labels" (`sample_label_in_progress.printing_count > 0`),
 * given the SQL that names the sample's id. A sample entered in Beeline cannot be edited while this holds, so the trap
 * sample's own route (`loadTrapSample`) and the Samples listing's Edit button (`SampleRow.labels_in_run`) both read it
 * here and cannot disagree about where the entry form is open.
 */
export const labelsInRunSql = (sampleId: string): string =>
  `EXISTS (SELECT 1 FROM sample_label_in_progress lp WHERE lp.sample_id = ${sampleId} AND lp.printing_count > 0)`;
