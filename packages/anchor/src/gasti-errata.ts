/**
 * Receipts anchored with the wrong datasetHash (10 to 12 Dec 2026). The first ZTE release recorded a ZteOutcomeRecorded
 * receipt with the result's digest as its datasetHash instead of the event's digest. Ledger receipts cannot be rewritten, so
 * each one is corrected here: receipt id -> the event digest it should have carried. The digests were taken after
 * `keys anchor-verify` and `keys verify` had confirmed the events against the separately anchored stream heads.
 *
 * The watchdog compares the event with the digest listed here, so a later change to one of these events is still reported.
 * This list is closed: a new mismatch is a fault to investigate, never an entry to add.
 */
export const GASTI_ERRATA: Readonly<Record<string, string>> = {
  "5e106d98-fe61-417c-960c-4878813804d5": "cad75482fd1998e81e2ddb50c863f6b32fbae5d25e0d0c735cda234a68b74349",
  "533a8826-051c-439e-a063-05565c4fecde": "eabed5eb624d5d3ccb2acbb88d77090c3e4d47fbae7cbdfd9bf8982988b38c44",
  "dd320cb4-7741-47b7-8d2f-b9a726bd5c9a": "847e64a170c81f66cc6220b4c3c9617fbe33d8ae630028b109732061421d42a2",
  "1d44c15b-c82b-4d5c-8ccc-315ff9cfda87": "9dc3cf3a0bf8d0f63208924a99c0aad282917483fbb66c48bb3417f56fee0a8e",
  "d21c842c-ad4c-4104-b041-7720a22d9c8a": "3b7dd199d942045c0f232fb0dc572de2a2c53fef26f99d85ff68923584b8f3fd",
  "f2990b54-b0b9-453b-a9bd-4c4f21e3e53f": "f19c4388b47f9c6dd6deae8dd6a2e748b9eaa52e30b536c1c20a3f9dd76c63ff",
  "548c6ae7-2b6f-4420-8cf4-2ccdd5109ed5": "c6fc31e2132f9acad3668f636cf41b1b8c585d6c96d7aca84247969a6e7199be",
  "9f9d4487-8560-4a95-ab1c-d0dd640793cf": "081d1a87574e768c8019cec52095d551760b22ae0da4e4abfd37fdd4fb4394ec",
  "6a99d60a-c4c6-4f87-a7a7-c97af5da24f2": "64676a8f6765be0678663de1845c17af8fc8e00d3af0ef80e885484c44f853bc",
  "81f9bf6a-7f71-4804-aab5-acb5ed0cdb31": "e6b287065a39113e3f191b80cdd5c33150bb8e65a40b5c304af822c612f55c6e",
  "f055d8a9-3358-4e50-836c-3fc2a61638b3": "f6507eee41049efd4267e4737df23dda878431be16dbca1c2aaca318c919ee20",
  "39c7873a-36cc-4dab-b7da-2c05d21c5eb6": "6f2aee7ea67eb6aa3945b6a86234018dce27e276c0f5dccbbc2fee2e09fce9e1",
  "156e8c0f-6a34-4f2f-99c1-872f34188153": "bcd5527c95b112aeb937b7b0c14242e5a2abff340fb397d91daaa515cceede16",
  "d5ebc3d4-466c-4088-9e12-73de27adf79e": "8a436f6a73601d4ae47629c2afb8140304ad876dafdef0f1ef50c5bd9c58114c",
  "5da0c173-2852-4f85-bf12-4d3bdc8b4918": "910ff85ef128f6466225257fbabfd566127f06454ed1643650a5f771f77620f1",
};
