# The cSlope project file (.cslp)

This is the specification of the `.cslp` project file, format version 1. The reader and writer the app uses are `packages/desktop/src/features/project/cslp.ts` (with `zip.ts`, `canonical-json.ts` and `input-hash.ts` beside it); `packages/desktop/scripts/check-project.ts` opens a file and prints what it holds. The Python package opens, changes and saves one with `cslope.project.open` and `Project.save`, on the reader and writer of the Rust crate `cslope-project` (`packages/engine-rs/crates/cslope-project`, `project.rs` and `archive.rs`): a strict reader of this version's files (a member, entry or value it does not know is an error naming it; earlier versions are refused with a message to open them in the app and save them) and a writer that writes what the app writes. The browser page (app.cslope.com) writes a project of one model with the same writer, compiled to WebAssembly (`crates/cslope-project-wasm`, `project_from_definition`): the model is the app's `modelFromDefinition` of the page's analysis document, and the page's result is saved with the input hash of what it was computed for, so it is kept only when the model reads back as that input. The user documentation is `packages/website/src/docs/file-format.mdx`.

The Rust reader is the reference for what a file of this version may hold: a file that conforms to this specification opens in `cslope-project` (the app's reader is more lenient: it also repairs and migrates). Where this document and the Rust reader disagree, one of them is wrong and is fixed, in the same change as the other when the format changes; a change to the format changes the app's reader and writer, the Rust crate and this document together (CI checks that their version constants are equal). The save policy for a result whose model changed is in section 5.

The words *must*, *must not* and *may* are used in their usual normative sense. A *reader* is any program that opens a project file; a *writer* any program that saves one.

## 1. Container

A project file is a ZIP archive (PKWARE APPNOTE, version 2.0 features only):

- no ZIP64, no encryption, no multi-disk archives, no data descriptors;
- entry names in UTF-8 (general purpose flag bit 11), with `/` as the separator and no leading `/`, `./` or `..` components;
- every entry is either *stored* (method 0) or *deflated* (method 8);
- a reader must not take the file's extension as evidence of its content: a project file is recognised by its first four bytes (`PK\x03\x04`) and its `manifest.json`.

Layout (the entries in the order a writer writes them; the optional ones only when there is something to write):

```
<name>.cslp
├── manifest.json                 the format and its version, who wrote the file and when
├── project.json                  the project: schema version, the models' order, the active model, units
├── models/<id>/model.json        one model, without the outcome of its run
├── models/<id>/result.json       the outcome of its run (optional)
├── models/<id>/backgrounds.json  the drawings placed under it (optional)
├── assets/index.json             the attachments (optional, with assets/)
├── assets/<id>.<ext>             the attachments themselves
└── thumbnail.png                 the active model's result sheet, small (optional)
```

The model folders come in the order of `project.json`'s `models`; within a folder, `model.json`, `result.json`, `backgrounds.json`. The attachments come in the order of their ids (sorted as strings). `thumbnail.png` is last. The writer deflates every JSON entry and `thumbnail.png` is stored; every attachment is stored, whatever its type (files of earlier versions may have deflated attachments). A reader must accept either method for any entry.

Every entry carries the same DOS date and time in its local and central headers: the manifest's `modified`, in the writer's local time, to 2 s. (A writer that writes an archive for comparison only may use any constant; the first `.cslp` layout wrote 0.)

Limits a reader enforces, before anything is unpacked: the file is at most 500 MB (its drawings are stored in it, up to 100 MB each); an entry may declare at most 100 MB uncompressed; the deflated JSON entries actually unpacked may declare at most 200 MB together, and the deflated attachments read 500 MB together, apart from the JSON entries (a stored entry is bytes the file holds, so it cannot unpack to more than the file's size; the writer stores the drawings). Entries that share a local header or overlap are refused. An entry that unpacks to more than its central directory declares is damaged, and the reader stops at the declared size. A reader reads the central directory, unpacks the JSON entries it needs, and leaves the attachments and the thumbnail until they are asked for.

## 2. JSON entries

Every JSON entry is a UTF-8 text without a byte order mark, and a writer writes it canonically:

- the members of every object in the sorted order of their keys (code unit order, as JavaScript's default sort gives it);
- 2-space indentation, as `JSON.stringify(value, null, 2)` lays it out, one array element or object member per line;
- `\n` line ends, and one `\n` after the closing brace;
- numbers as `JSON.stringify` gives them (shortest round-trip form; no `+`, no leading zeros, exponent as `1e21`); a non-finite number is written as `null`;
- no member whose value is `undefined`.

So the same project saved twice, with the same `modified`, is byte for byte the same file, and two saves can be compared line by line. A reader must accept any valid JSON (other key orders, other white space) all the same.

### 2.1 Unknown members and forward compatibility

A reader must ignore any member it does not know, in any JSON entry, and must not carry it over to a file it writes. A reader must ignore entries it does not know (other names, other folders). A writer must not write members or entries that this document does not define under the format version it declares.

## 3. Versioning

The format version and the project schema version are constants in three places that must move together: `CSLP_FORMAT_VERSION` (`cslp.ts`), `PROJECT_FILE_VERSION` (`persistence.ts`) and `FORMAT_VERSION` / `PROJECT_SCHEMA_VERSION` in `crates/cslope-project/src/project.rs`. CI fails when they differ (`packages/engine-rs/tools/check-format-versions.ts`). A release of the app that raises either is followed by a release of the Python package the same day: a released `cslope` refuses files of a newer version.

`manifest.json` carries two integers:

- `formatVersion`: the version of this layout. It rises only on a change an older reader cannot ignore (a file an older reader would misread, not just read incompletely). This document describes version 1.
- `minReaderVersion`: the oldest format version a reader must understand to read this file correctly. A reader whose newest known format version is below `minReaderVersion` must refuse the file with a message that names the writer: *This project was saved by a newer cSlope (<generator>); update to open it.* A reader must open a file whose `formatVersion` is newer than its own as long as `minReaderVersion` is not, ignoring what it does not know.

The project's own content has a second version, `project.json`'s `version`: the schema of the models (the app's `PROJECT_FILE_VERSION`), with the migrations a reader applies to older models (see 4.2). The two are independent: the schema version rises when a model's meaning changes, the format version when the archive's layout does.

## 4. The entries

### 4.1 manifest.json

```json
{
  "appVersion": "0.1.0-beta.2",
  "created": "2026-11-04T09:00:00.000Z",
  "format": "cslope-project",
  "formatVersion": 1,
  "generator": "cSlope 0.1.0-beta.2",
  "minReaderVersion": 1,
  "modified": "2026-11-04T10:00:00.000Z"
}
```

| Member | Type | Meaning |
| --- | --- | --- |
| `format` | string | Always `"cslope-project"`. A reader refuses any other value. |
| `formatVersion` | integer ≥ 1 | The layout's version (section 3). Required. |
| `minReaderVersion` | integer ≥ 1 | The oldest reader that may read the file (section 3). Required from format 1 on; a reader takes a missing value as `formatVersion`. |
| `appVersion` | string | The version of the program that saved the file (`"unknown"` when it has none). |
| `created` | string, ISO 8601 (UTC, as `Date.toISOString`) | When the project file was first saved. Kept over saves: a reader passes it to the project (`created`), and a writer writes the project's value, or `modified` for a project never saved before. |
| `modified` | string, ISO 8601 | When this file was saved. |
| `generator` | string | The program and version that saved the file, for messages: `"cSlope <appVersion>"`. |

### 4.2 project.json

```json
{
  "activeModelId": "model-2",
  "models": [
    "model-1",
    "model-2"
  ],
  "settings": {},
  "units": "SI",
  "version": 3
}
```

| Member | Type | Meaning |
| --- | --- | --- |
| `version` | integer ≥ 1 | The project schema version: `PROJECT_FILE_VERSION` in `packages/desktop/src/store/persistence.ts`, whose comment lists what each version changed. A reader migrates older models up to its own version; a file without one is version 1. |
| `activeModelId` | string | The id of the model shown when the project opens. A reader takes the first model when it names none. |
| `models` | array of strings | The models' ids in order; each must have a folder `models/<id>/`. A reader refuses a file that names a model without `models/<id>/model.json`, and appends (in name order) any model folder the list does not name, so nothing in a file is lost. |
| `units` | `"SI"` | The unit system of every number in the file: metres, kN, kPa, kN/m³, degrees. Only `"SI"` is defined; a reader refuses any other value rather than misread the numbers. |
| `settings` | object | Project-wide settings. None are defined in format 1; a writer writes `{}`. |

### 4.3 models/\<id\>/model.json

One model, as the app's `ModelEntry` (`packages/desktop/src/store/types.ts`) without the run fields `runState`, `progress`, `result`, `errorMessage` (they belong to `result.json`) and without `backgrounds` (`backgrounds.json`). The folder name is the model's id; `model.json` repeats it in `id`, and the folder name wins when they differ.

A reader validates every member by name as the app does for a JSON project (`parseProjectData` in `persistence.ts`): a member of the wrong shape is dropped or replaced by its default, an unknown member is dropped. The members of a model are, in brief:

| Member | Content |
| --- | --- |
| `id`, `name`, `orientation` (`"ltr"` or `"rtl"`) | identity and the direction of sliding |
| `projectInfo` | title block: `title`, `subtitle`, `client`, `projectNumber`, `revision`, `author`, `checker`, `date`, `description`, `canvasWidth`, `canvasHeight` |
| `coordinates`, `coordinateExpressions`, `parameters` | the ground surface `[x, y][]`, its expressions and the parameters they use |
| `materials`, `materialBoundaries`, `regionMaterials` | the materials (each with a `model` of the engine's `MaterialModel`), the boundaries between layers, the material of each region |
| `piezometricLine`, `waternet` | water: the piezometric lines (with `freeWater`, `mainLineId`, `rapidDrawdown`), head and reference lines |
| `udls`, `lineLoads` | distributed and line loads |
| `reinforcements`, `piles` | reinforcement and piles. A reinforcement row with `pullout` `"interface"` has `scaleFactor` (α on the interface friction, above 0 and at most 1) and `minEmbedment` (m, ≥ 0); a file without them (written before 2026-12-28) is read with 0.8 and 1, and its saved result is then out of date |
| `customSearchPlanes`, `customPlanesOnly`, `blockSearchObjects`, `analysisLimits` | the search: custom surfaces, block search objects, entry and exit ranges |
| `options` | the engine's `AnalysisOptions` (method, slices, tolerances, partial factors, seismic loads, the unit weight of water, finite element settings, 3D effects). `sgi3d.capF3D` limits F3D to 1.25 × F2D; without the member it is limited |
| `earlierStage`, `importNotes` | an earlier construction stage; what an import from another program's file noted |
| `editViewOffset`, `editViewScale`, `resultViewOffset`, `resultViewScale`, `viewOffset`, `viewScale`, `mode` | the views |
| `resultViewSettings` | the result sheet: annotations, paper frame, extents, what is drawn |

`options.waterUnitWeight` (optional, since 2026-11-11) is the model's unit weight of water γw in kN/m³; a reader keeps it when it is a number greater than 0 and drops any other value without an error. Absent (every file saved before it, and a model left at the default) is 9.807 kN/m³, so older files open and run unchanged. The app does not write it when the model uses the default.

`options.tensionCrackStrength` (optional, since 2026-12-28) is the strength in the automatic depth of the tension crack (`options.tensionCrackAuto`): `"developed"` takes c/F and tan φ/F with the factor of safety of each surface. It is written only as `"developed"`; a reader keeps that value and drops any other without an error. Absent (every file saved before it, and a model left at the default) is full strength, so older files open and run unchanged. Without `tensionCrackAuto` it has no effect. In a saved result, `criticalSurface.crack.strength` (`"full"` or `"developed"`, optional) is the strength the depth of that crack was computed with; it is absent in older results, for an entered depth and for a crack at a base angle. Both are compatible additions like the ones below, with one difference: an older app that ignores the option runs the model with full strength.

`options.maxEntryAngle` and `options.maxExitAngle` (optional, since 2026-12-29) are the largest inclinations in degrees of a slip surface at its entry (the crest) and at its exit (the toe); steeper surfaces are not analyzed. Each is written only when it is set; a reader keeps a number greater than 0 and less than 90 and drops any other value without an error. Absent (every file saved before it, and a model left at the default) is no limit, so older files open and run unchanged. An older app that ignores the options runs the model without the limits.

`resultViewSettings.annotations[].hidden` (optional, since 2026-11-22) marks a material table or a color bar turned off in Layers: it keeps its place in the annotations and the layer order and all its settings, and is not drawn, hit or exported. It is written only as `true`, and only on an annotation of type `"material-table"` or `"color-bar"`; a reader keeps it only there and only as `true`, and drops it elsewhere without an error. Absent: shown, as in every file saved before it. A sheet has one color bar at most: a reader keeps the first annotation of type `"color-bar"` in the list and drops the others (files saved before could hold several).

These two members and the `"criticalSurface"` key below are compatible additions: the format version and the project schema version stay 1 and 3. An older app ignores them (it shows a table or bar that is off, draws the surfaces, and reads `"surfaces"` as the layer of the other surfaces), which is reading the file incompletely, not misreading it (section 3); no model's meaning changes, so no migration is needed. The strict Rust reader of an older Python package refuses a file that has them (an unknown member), as for `options.waterUnitWeight`; the reader of this version accepts them.

`resultViewSettings.showSurfaces` (optional, since 2026-11-22) turns every slip surface of the result sheet off, the critical one too (Layers › Surfaces); it is written only as `false`, and a reader keeps it only when it is `false`. Absent: drawn, as in every file saved before it. In `resultViewSettings.layerOrder` (the order of the sheet's layers, bottom first) the key `"criticalSurface"` of files saved before 2026-11-22 names the same layer as `"surfaces"`: a reader reads it as `"surfaces"` and keeps the first of the two where it stands, so an older file opens with its surfaces where they were; a writer writes `"surfaces"` only.

`resultViewSettings.annotations[].plotStyle` (optional, since 2026-11-22) is the style of a slice plot (an annotation of type `"plot"`, Properties › Plot), an object whose members are each optional and written only where they differ from the plot's default look: `color` (`"#rrggbb"`, the series; absent: the theme's plot color), `line` (`"dashed"` or `"none"`; absent: solid), `lineWidthPx` (px, 1 px = 0.1 mm on the paper, 0.5 to 30), `marker` (`"none"`, `"square"`, `"triangle"`, `"plus"` or `"cross"`; absent: a circle), `markerSizePx` (the markers' width in px, 2 to 100), `markerOpen` (only `true`: outlined markers), `showTitle`, `showAxisTitle`, `showGrid` and `showBorder` (only `false`: that part not drawn), `fontSizePx` (the tick values' size in px of the F label's unit, 4 to 48, absent: 11; the title is 10/9 of it; `fontSize` in annotation px, 4 to 36, before 2026-11-23, see below) and `xMin`, `xMax`, `yMin`, `yMax` (fixed ends of the axes; a pair that leaves no range is not used). A reader keeps it only on a plot and only its valid members (a value out of range or of another type dropped without an error), and leaves it out when nothing is left. Development builds between 2026-11-22 and 2026-11-23 wrote the two sizes in mm as `lineWidth` and `markerSize` (0.05 to 3 and 0.2 to 10); a reader takes them, where the px member is absent, as px (× 10) and writes the px member, so such a file draws as before. No released version wrote them. Absent: the plot is drawn as in every file saved before it. Like `hidden` it is a compatible addition (the format version stays 1, the schema version 3): an older app draws the plot in its default look, which is reading the file incompletely; the strict Rust reader of an older Python package refuses it as an unknown member, the reader of this version accepts it, and an unknown member inside `plotStyle` is an error naming its path. A sheet's style is not part of the input hash (section 6), so a result stays when the style changes.

`resultViewSettings.annotations[].fontSizePx` (optional, since 2026-11-23) is the text size of a text annotation or a material table, and `plotStyle.fontSizePx` that of a slice plot's tick values, in px of the F label's unit: 12 px is 10 pt, about 0.294 mm a px, whatever the paper size (as `layerStyles.fosLabel.fontSize`, `customSurfaces.fontSize` and `frame.fontSize`). Absent: 14 for a text annotation, 7 for a material table, 11 for a plot (a new material table is written with 10, the default sheet's title and subtitle with 29 and 17). Files saved before hold the size as `fontSize` in annotation px: the paper's shorter side / 600, about 0.35 mm on A4 and 0.99 mm on A1, so that text grew with the paper. A reader takes `fontSize`, where `fontSizePx` is absent, as px × (210 / 600 mm) / (10 / 12 pt × 0.3528 mm), about 1.19, rounded to 6 decimals (`fontSize` 12 is `fontSizePx` 14.285714), so the text looks as before on A4 (on A3 and larger it is now smaller than before, since it no longer grows with the paper); a `fontSizePx` that is present comes first, and a bad one is dropped, not replaced by `fontSize`. A writer writes `fontSizePx` only, so a file saved again is not converted twice. The app's reader keeps an annotation's `fontSizePx` when it is a finite number (as it kept `fontSize`) and a plot's from 4 to 48; a `fontSize` on a color bar or a plot annotation (which drew nothing with it) is read the same way. These are compatible changes (the format version and the schema version stay 1 and 3): an older app draws a file of this version with its default text sizes, which is reading it incompletely; the strict Rust reader of an older Python package refuses `fontSizePx` as an unknown member, the reader of this version accepts both keys. The color bar's sizes are not stored and still grow with the paper.

`resultViewSettings.layerStyles.grid` (optional, since 2026-11-22) is the style of the sheet's grid (Layers › Grid): `color` ("#rrggbb"), `width` and `minorWidth` (px, 0.1 to 30, as the other layers' widths; 1 px is 0.1 mm on the paper) and `subdivisions` (a whole number from 2 to 10: minor lines that divide each grid interval; absent: no minor lines). A reader keeps each member only with a valid value and drops the others without an error; absent members draw the grid as before. In `resultViewSettings.layerOrder` the key `"grid"` places the grid among the layers; absent, it is drawn where it always was, over the soil colors and drawings and under the model's lines. Whether it is drawn is still `showGrid`, and its spacing `gridLineSpacing`. A spacing of the grid's own (`gridLineSpacing`) without a tick spacing (`gridSpacing`) now also places the labelled ticks: at the smallest multiple of the grid spacing that is at least the automatic tick spacing, so a file saved with both opens with its ticks on grid lines (before, the ticks kept the automatic spacing). These are compatible additions as above: the format version and the project schema version stay 1 and 3; an older app ignores them and draws the grid with its default style, and the strict Rust reader of an older Python package refuses a file that has them.

`resultViewSettings.layerStyles.frame` (optional, since 2026-11-23) is the style of the sheet's frame (Layers › Frame: the plot frame, the ticks along its left and bottom edges and their labels): `color` ("#rrggbb", of the frame, the ticks and the labels), `width` (the plot frame's line in px, 0.1 to 30; 1 px is 0.1 mm on the paper, absent: 4 px, 0.4 mm), `fontSize` (the tick labels' size in px of the F label's unit, 4 to 72: 12 px is 10 pt, about 0.294 mm a px, whatever the paper size; absent: 11) and `labels` (`false`: the ticks are not labelled). A reader keeps each member only with a valid value and drops the others without an error. In `resultViewSettings.layerOrder` the key `"frame"` places the frame among the layers; absent, it is drawn over the model's layers and under the paper annotations. Whether it is drawn is `resultViewSettings.paperFrame.showFrame` (always written; until now it had no function, and the released versions always wrote `true`), and its ticks are still `gridSpacing` (the tick spacing) and `minorTicks`, now set in the frame's properties. Compatible additions as above: the format version and the schema version stay 1 and 3; an older app ignores them and draws the frame as before, and the strict Rust reader of an older Python package refuses a file that has them.

The widths and sizes in `resultViewSettings.layerStyles` (`width` of `femMesh`, `surfaces`, `customSurfaces`, `criticalSurface`, `slices`, `grid` and `frame`, `minorWidth` of `grid`, `size` of `center`, the radius of the center's dot) and the `width` of a reference annotation (`resultViewSettings.annotations[]` of type `"reference"`) are px of the paper: 1 px is 0.1 mm, whatever the paper size (since 2026-11-23). A reader keeps a layer's `width` from 0.1 to 30 and a `size` from 0.5 to 50 (before: 0.1 to 10 and 0.5 to 20), and a reference annotation's `width` when it is greater than 0, as before. Absent, the defaults are: `criticalSurface` 4, `surfaces` 1.5, `customSurfaces` 4, `slices` 1.5, `center` 8, `femMesh` 1, a reference annotation 4. Before, these were px of the sheet at paper zoom 1 (the PDF's page laid out 1200 px wide: about 0.26 mm on A4 landscape and 0.74 mm on A1; the other surfaces' 1 px was 0.15 mm, the critical surface's 1.5 px 0.38 mm in the PDF), except the grid's and the frame's, which were 0.1 mm already. The keys are unchanged and no value is converted when a file is read: a width saved before draws at its number in the new unit (a critical surface of 3 px saved on A4 drew about 0.8 mm wide and now draws 0.3 mm). Files with the default widths, which store none, draw at about the size they did on A4. The format version and the schema version stay 1 and 3: the change is to how the sheet is drawn, not to a model or its result.

The user documentation (`packages/website/src/docs/file-format.mdx` and the reference pages it links) describes the meaning of these; the TypeScript types are the exact schema.

### 4.4 models/\<id\>/result.json

The outcome of the model's last analysis. Absent when the model has no outcome (never run, or still running when saved).

```json
{
  "engine": {
    "sourceHash": "00e5e7acb74d2a35cfdc256137ad128deb4f8e7a14a8ca1d38ce1e056c88d02d",
    "version": "0.1.0"
  },
  "errorMessage": null,
  "inputHash": "4b1c…e9",
  "result": { "minFOS": 1.25, "method": "Bishop", "allSurfaces": [], "criticalSlices": [], "criticalSurface": null, … },
  "runState": "done"
}
```

| Member | Type | Meaning |
| --- | --- | --- |
| `runState` | `"done"` or `"error"` | What the analysis ended in. A reader ignores a `result.json` with any other value. |
| `result` | the engine's `AnalysisResult`, or `null` | The result when `runState` is `"done"`: `minFOS`, `maxFOS`, `method`, `criticalSurface`, `allSurfaces`, `criticalSlices`, `elapsedMs`, warnings, and the optional `fem`, `sgi3d` and reliability parts. An `sgi3d` part without `capped`, `f3dUncapped` and `options.capF3D` is from a version that did not limit F3D; such a part calls the annex's eq. 2-1 `"2-3"` in `equation`. A reader drops a result of another shape (the model opens without one). |
| `errorMessage` | string, or `null` | The message when `runState` is `"error"`. |
| `inputHash` | string, 64 lowercase hex digits | The hash of the model's analysis input the result was computed for (section 5). |
| `engine` | object | The engine that computed it: `version` (the engine package's version) and `sourceHash` (the SHA-256 of the engine's sources, `packages/engine/src/wasm/BUILD-INFO.json`); empty strings when unknown. |

The outcome is read from `result.json` only: run fields in `model.json` are ignored. A reader keeps a result whose `inputHash` differs from the model's current input (the file may have been edited by hand, or the hash's definition may have changed between versions); it may show it as out of date. The app does (an amber ring for the run state in the Models panel, "Result out of date"; a note at the top of the result summary and in the PDF and slice data exports; the result still viewable); `check-project.ts` reports it.

The Python reader (`cslope.project`) reads `model.json` and the other entries strictly (an unknown member is an error naming it) but `result.json` leniently: a result it cannot read, damaged or with a member a newer cSlope added, is left out with a warning and the model opens without it (the result can be computed again; a model cannot). An earlier stage's water tables keep their `followBoundary` and `freeWater` when they are booleans, false too (a reader that dropped a false one changed the stage's water: the engine reads a missing `followBoundary` as true).

The input hash is taken of the model as it reads back from its `model.json`: a writer that holds values the load normalizes (an option at its default, such as `bothDirections: false`) hashes the model read back, so a result's hash at the end of its run is the hash of the model the file opens as.

A writer that changes a model without running it again must not write the model's old result with a new hash: it writes no `result.json` for that model, and leaves `thumbnail.png` out (it shows a result). The Python writer applies this policy on every save; `cslope analyse site.cslp --write` runs models again and writes their results with the current hash and `engine: { "version": <the cslope version>, "sourceHash": "" }`.

### 4.5 models/\<id\>/backgrounds.json

The drawings placed under the model: each an attachment of the file (an image, a page of a PDF, or the model space of a DWG or DXF drawing), optionally cropped, placed in the model by a 2D affine transform. A JSON array; absent when the model has none. The same attachment may be placed by several models, each with its own page, crop and calibration; the attachment is written once.

```json
[
  {
    "assetId": "5b1e0f6a-2c4d-4e8f-9a1b-3c5d7e9f1a2b",
    "calibration": {
      "axes": {
        "x": [{ "source": [85.04, 425.2], "value": 0 }, { "source": [651.97, 425.2], "value": 40 }],
        "y": [{ "source": [85.04, 425.2], "value": 0 }, { "source": [85.04, 141.73], "value": 10 }]
      },
      "mode": "axes",
      "points": []
    },
    "crop": { "x0": 56.69, "x1": 680.31, "y0": 42.52, "y1": 453.54 },
    "id": "drawing-a",
    "name": "Section A-A",
    "opacity": 0.5,
    "order": 0,
    "page": 1,
    "showInResults": true,
    "transform": { "a": 0.0706, "b": 0, "c": 0, "d": -0.0353, "e": -6, "f": 15 },
    "visible": true
  }
]
```

*Source units* are the drawing's own coordinates, with the origin at the top-left corner of the page (or image) and y downwards: pixels of an image, points (1/72 in) of a PDF page as it is displayed (its `/Rotate` applied, its crop box as the page). A DWG or DXF drawing's source coordinates are its model space coordinates in its own units with y turned downwards: (u, v) = (x, −y); its "page" is the extent of its line work, which a writer does not store (so a placement does not move when a later reader reads more or less of the drawing). With metres per drawing unit k (from `$INSUNITS`), the transform that keeps the drawing's coordinates is `{ a: k, b: 0, c: 0, d: −k, e: 0, f: 0 }` (calibration mode `"drawing"`). *Model coordinates* are metres, y upwards.

| Member | Type | Meaning |
| --- | --- | --- |
| `id` | string matching `[A-Za-z0-9_-]+` | The placement's id, unique within the model (the model's `locks.backgrounds` refers to it). A reader gives an entry without a valid id `drawing-<n>` (n its position, from 1) and makes repeated ids unique. |
| `assetId` | string | The id of an entry of `assets/index.json`. A placement whose attachment is not in the index is dropped on read. |
| `transform` | object `{ a, b, c, d, e, f }` of numbers | The placement: model = M · source, `x = a·u + c·v + e`, `y = b·u + d·v + f` for a source point (u, v). Required; a reader drops an entry whose transform is not finite or is singular (`a·d − b·c` nearly 0). |
| `page` | integer ≥ 1 | The page of a PDF (or the image of a multi-page TIFF), from 1. Absent: the first. |
| `crop` | object `{ x0, y0, x1, y1 }` of numbers | The part of the page shown, in source units. Absent: the whole page. A reader orders the corners and drops an empty rectangle. |
| `calibration` | object | How the transform was found, so that it can be changed later; a reader does not recompute the transform from it. `mode`: `"points"` (two or more source → model point pairs: two give a similarity, three or more a least-squares affine), `"axes"` (two ticks on each axis with their values, x and y scaled separately, no rotation), `"scale"` (one point pair, the origin, and a scale) or `"drawing"` (the transform as stored, without inputs). `points`: an array of `{ "source": [u, v], "model": [x, y] }`. `axes` (axes mode): `{ "x": [{ "source": [u, v], "value": x }...], "y": [...], "reuseFrom"?: "<model id>/<placement id>" }` (with `reuseFrom`, one tick per axis and the other placement's scales). `scale` (scale mode): `{ "metersPerUnit": number > 0, "unit": "px" \| "pt" \| "mm" \| "du" }`, the scale as typed (1 mm = 72/25.4 pt; `du`: a DWG or DXF drawing's own unit). A missing or unknown `mode` reads as `"drawing"`. |
| `name` | string | A name of the user's. Absent: the attachment's `originalName` (with the page). |
| `opacity` | number, 0 to 1 | Default 1; clamped. |
| `visible` | boolean | Default true. |
| `order` | number | Drawing order among the model's drawings, lowest first (drawn first); default the entry's position. |
| `showInResults` | boolean | Also drawn in the result view and the PDF export. Default false. |
| `hiddenLayers` | array of strings | A DWG or DXF drawing: the names of its layers that are not shown (nor snapped to, nor picked). Absent: all shown. A reader drops entries that are not strings and repeated names; names of layers the drawing does not have are kept (and do nothing). |
| `invertInDark` | boolean | An image or PDF drawing: drawn with its colours inverted in the dark theme. Default true; written only as `false`. |

Whether a placement is locked on the canvas is part of the model: `locks.backgrounds` in `model.json` (an array of placement ids); a reader drops ids of placements the model does not have.

**The first form.** Files written before placements had calibrations hold entries whose `transform` is `{ originX, originY, scale, rotationDeg?, mirrored? }`: the model coordinates (m) of the image's bottom-left corner, metres per pixel (> 0), a rotation counter-clockwise about that corner (degrees, default 0), and a mirror left to right in place before the rotation (default false); without `id` or `calibration`. A reader converts such an entry to the affine transform with the image's size (W × H pixels, read from the image's header): with s the scale, the local placement `x' = s·u` (mirrored: `s·(W − u)`), `y' = s·(H − v)`, rotated by the angle and moved to the origin; `calibration` becomes `{ "mode": "drawing", "points": [] }`. When the image's size cannot be read, H and W are taken as 0. A writer writes the form above only.

The new members are optional additions an older reader ignores (section 2.1): it drops a placement whose transform it does not know (it reads the file incompletely, not wrongly), so the format version stays 1.

### 4.6 assets/index.json and assets/\<id\>.\<ext\>

The attachments: a JSON array, one entry per file under `assets/`. Absent (with the folder) when there are none. A writer writes only the attachments some model refers to (today: from `backgrounds.json`), each once however many placements refer to it; the others are dropped at save. The app places PNG, JPEG, TIFF, PDF, DWG (`image/vnd.dwg`, extension `dwg`) and ASCII DXF (`image/vnd.dxf`, extension `dxf`) files (at most 100 MB each) and tells the type from the bytes, not the name.

```json
[
  {
    "addedAt": "2026-11-04T09:30:00.000Z",
    "bytes": 70,
    "id": "0c8f4a2e-6b1d-4f3a-9e7b-2d5c8a1f6e43",
    "mime": "image/png",
    "originalName": "section.png",
    "path": "assets/0c8f4a2e-6b1d-4f3a-9e7b-2d5c8a1f6e43.png",
    "sha256": "…"
  }
]
```

| Member | Type | Meaning |
| --- | --- | --- |
| `id` | string matching `[A-Za-z0-9_-]+` | The attachment's id; a UUID for new attachments. Unique in the index (a repeated id: the first entry counts). |
| `path` | string | The entry's name: `assets/<id>.<ext>`, with the extension of the type (`png`, `jpg`, `webp`, `gif`, `bmp`, `tif`, `svg`, `pdf`; `bin` for other types). |
| `mime` | string | The media type. |
| `bytes` | integer | The size in bytes. It must equal the size the archive declares for the entry; a reader drops an entry that does not match, as it drops one whose `path` does not exist or does not name its `id`. |
| `sha256` | string, 64 lowercase hex digits | The SHA-256 of the bytes. A reader checks it when the attachment is read, and refuses the attachment (not the project) when it does not match. |
| `originalName` | string | The name the file had when it was attached. |
| `addedAt` | string, ISO 8601 | When it was attached. |

### 4.7 thumbnail.png

A PNG of the active model's result sheet, about 320 px wide, stored. Written when the result view is on screen and drawing it takes at most about 100 ms; otherwise left out. A reader must not rely on it.

## 5. The input hash

`inputHash` in `result.json` is the SHA-256, as 64 lowercase hex digits, of the UTF-8 bytes of the canonical JSON (section 2) of

```json
{ "definition": <definition>, "options": <options> }
```

where `definition` is the engine's `SlopeDefinition` of the model in canonical orientation, exactly as the app sends it to the engine (`buildSlopeDTOFromModel` in `packages/desktop/src/store/helpers.ts`: the ground surface, the materials with their engine names, the water, loads, reinforcement, piles, boundaries and region assignments, the search limits, an earlier stage), and `options` is the model's `options` as saved. Nothing else of the model (its name, views, annotations, result settings) is in it. The one implementation is `analysisInputJson` / `analysisInputHash` in `packages/desktop/src/features/project/input-hash.ts`.

The canonical JSON's numbers are those of ECMAScript's `Number.prototype.toString`; the Rust implementation (`ryu-js`, `crates/cslope-project/src/canonical.rs`) is checked against Bun's `JSON.stringify` on a sample of random doubles in the golden corpus, and `input_hash` against `analysisInputHash` for every model of the corpus and every verification problem.

## 6. Model ids

A model's id names its folder, so it must match `[A-Za-z0-9_-]+`. The app gives new models ids of the form `model-<UUID>`. A model with any other id (a hand-edited file) is given a new UUID when the project is opened or saved, and `activeModelId` follows; nothing else in a project refers to a model by its id.

## 7. Files of earlier versions

Readers open two earlier formats and convert them on read; a save writes the layout above (a project opened from a `.json`/`.cslope` file is saved under a new name, next to the old file).

- **JSON project** (`.json`, `.cslope`; cSlope up to 0.1.0-beta.2): a single UTF-8 JSON object, with or without a byte order mark, `{ "version", "activeModelId", "models": [ModelEntry with its run fields] }`; a file without `version` is schema version 1. Recognised by its content: the first non-blank character is `{`.
- **The first .cslp layout** (never released): `manifest.json` (`format`, `formatVersion: 1`, `appVersion`, `created`), `project.json` with the models in an array (without run fields) and `results.json` `{ "models": { "<id>": { "runState", "result", "errorMessage" } } }`. Recognised by a `.cslp` archive without any `models/<id>/model.json` entry whose `project.json` has a `models` array.

The test fixtures in `packages/desktop/src/features/project/fixtures/` hold one small file of each format that must stay readable: `legacy-json-v1.json`, `legacy-json-v3.json`, `cslp-3file.cslp`, `cslp-v1.cslp` (this layout, with a background of the first form of `backgrounds.json`) and `cslp-v1-drawings.cslp` (this layout with one PDF placed in two models, page 1 and page 2, made by `scripts/make-project-fixture.ts`).

## 8. Saving

The app saves atomically: the archive is written to `<file>.tmp-<random>` next to the target, flushed, and renamed over the target; on failure the temporary file is deleted and the target is untouched. On Windows, when the target cannot be replaced because another program holds it, the file is written in place instead.

Results are optional on save (`writeProjectArchive(file, { results: false })` writes the project without any `result.json`); the app always writes them.
