# KAP financial statement files

What a quarterly KAP file looks like, for anyone touching the downloader, the parser or the golden dataset. Counts below come from 246 files of 2026/2 (a partial download); the full quarter has more files and may contain cases not listed here; #124 and #125 were found that way.

## Download

```
GET https://www.kap.org.tr/tr/api/financialTable/download/{year}/{quarter}
```

- Returns one zip per quarter with one file per filing: 778 files (28.6 MB, about 1 GB unpacked) for 2026/2 and 672 for 2026/1, measured on 2026-10-29.
- The response has no `Content-Length` and **ignores `Range`** (it answers `200` from the first byte), so a cut-off download cannot be resumed; it has to start again.
- Every member is deflated and written with a data descriptor: the local header has no sizes or CRC, they follow the data.
- Downloads are often cut off (between 3.7 and 15 MB in earlier tests; two complete downloads in about 10 seconds on 2026-10-29). Complete members can still be recovered from a partial zip: read each local header (`PK\x03\x04`), inflate with `zlib.decompressobj(-15)` until the stream ends, then check the CRC from the data descriptor. Do not find a member's end by searching for the next `PK` signature; it can occur inside compressed data.
- `bun run download {year} {quarter} data/raw` does all of this: it retries from the start with backoff, keeps the longest attempt, and reports recovered and lost files (#38).
- Raw files are never committed (decision [0001](decisions/0001-license.md)).

### What the zip contains

Compared with the disclosure list (`disclosure/list/main`, #40) on 2026-10-29:

- **One current version per filing.** A filing that was later corrected is left out: KAP marks it `isChanged: "DUZELTILEN"` in the list, and the correction (`"DUZENLENEN"`, linked by `relatedDisclosureOid`) is in the zip instead. 2026/2 has 17 such originals. The zip has no history of corrections; only the disclosure list has it.
- **A company can have more than one file in a quarter**, for example consolidated and solo statements filed separately (AVGYO, LXGYO in 2026/2).
- **Not every financial report is in it.** 2026/2 has 996 `Finansal Rapor` disclosures for 2026 Q2; 778 are in the zip, 17 are corrected originals, and 201 come from companies with no file in the zip at all. Of those, 162 have three-letter codes (brokers and portfolio managers) and 36 are banks and finance companies such as `TEB, TEBNK`. Why they are left out is not known.
- **A quarter's zip keeps growing** while filings arrive: the 2026/2 zip includes MILKS, published on 16.10.2026, and the 2026/3 zip already had 127 files on 29.10.2026. Download a quarter again after the filing deadline and compare it with the disclosure list before treating it as complete.

### Reconciling with the archive

`bun run reconcile <year> <quarter> [raw_dir] [data_dir]` (#205, [`reconcile.ts`](../apps/server/src/reconcile.ts)) downloads the quarter's zip and compares it with Zova by disclosure. It stores the files Vigil is missing, with their events, and leaves stored disclosures alone: the zip's bytes differ from the company download's only in whitespace, so they would only add a version with the same values. The differences are kept in Zova. Disclosures Vigil has that the zip does not are listed, with corrected originals marked (the zip has the correction). While the app runs, each quarter with financial reports recorded in the last 120 days is reconciled once a day.

Measured on 2026-11-16 against a store with the 2026/2 files of 29.10 (246 files), KATMR's file deliberately left out. The zip had 780 files. 536 were missing and stored, KATMR's among them, and 244 were already stored. One stored file was no longer in the zip, `BRGAN-BUR_1643015_2026_2.xls`, and no other file of that company was. **A file can leave the zip without a correction**, and the reconciliation is what shows it.

### The archive from 2023 year-end (#43)

`bun run archive-check <year> <quarter> [raw_dir] [--list]` ([`archive-check.ts`](../apps/server/src/archive-check.ts)) compares a downloaded quarter with the disclosure list. It asks for the period's `Finansal Rapor` disclosures from the day after the quarter to 270 days later and matches them by disclosure id. Every listed report without a file is given a reason: `corrected` when the zip has its correction instead, otherwise `not_in_archive` with the kind of filer read from its title (fund, portfolio manager, broker, bank, finance company or company). Files the list does not have and files that cannot be parsed are listed too.

All 12 quarters from 2023/4 (the first under IAS 29) to 2026/3 were downloaded on 2026-11-22 with `bun run download`: complete zips, nothing lost, 8,287 files stored in Zova. The check on the same day:

| Quarter | Listed | Files | Matched | Corrected | Not in zip: company | finance | bank | broker | portfolio mgr. | fund | Not listed | Broken |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 2023/4 | 1025 | 685 | 678 | 45 | 22 | 9 | 41 | 41 | 65 | 124 | 7 | 0 |
| 2024/1 | 792 | 616 | 615 | 28 | 1 | 0 | 41 | 38 | 68 | 1 | 1 | 0 |
| 2024/2 | 940 | 705 | 703 | 44 | 14 | 10 | 42 | 38 | 68 | 21 | 2 | 0 |
| 2024/3 | 813 | 633 | 632 | 29 | 1 | 0 | 43 | 39 | 68 | 1 | 1 | 0 |
| 2024/4 | 1029 | 728 | 721 | 29 | 17 | 11 | 44 | 43 | 73 | 91 | 7 | 0 |
| 2025/1 | 840 | 648 | 646 | 29 | 4 | 0 | 46 | 39 | 75 | 1 | 2 | 0 |
| 2025/2 | 998 | 738 | 738 | 43 | 11 | 12 | 48 | 39 | 79 | 28 | 0 | 0 |
| 2025/3 | 855 | 655 | 655 | 24 | 2 | 0 | 48 | 42 | 82 | 2 | 0 | 0 |
| 2025/4 | 1027 | 764 | 763 | 24 | 14 | 12 | 46 | 44 | 87 | 37 | 1 | 0 |
| 2026/1 | 879 | 672 | 672 | 25 | 1 | 0 | 48 | 43 | 88 | 2 | 0 | 0 |
| 2026/2 | 1002 | 782 | 782 | 17 | 10 | 9 | 47 | 43 | 91 | 3 | 0 | 0 |
| 2026/3 | 851 | 661 | 661 | 12 | 1 | 0 | 43 | 43 | 90 | 1 | 0 | 0 |

- **The archive is complete for what the zip carries:** every file in a zip is a listed report of the period except 21 (the "Not listed" column; not looked into further), and no file failed to parse.
- **What the zip leaves out is almost all outside v1's scope:** banks, brokers, portfolio managers, funds and factoring, leasing and consumer-finance companies. Funds appear in the list only for the half-year and year-end periods.
- **Companies left out** are 1 to 22 a quarter, more at half-year and year-end. Most issue only debt and have no shares traded (SHTRP, PLGAZ, NRLIN, KCSIS, FSDAT, lease certificate issuers); a few are traded (ARENA, ALTYZ, AKFEN, BALSU, OZGYO, ADGYO), each in one or two quarters. Their statements can be fetched with the single-company download below; `--list` prints them.
- The numbers change while late filings arrive; the last two quarters were checked before their windows closed.

### `checkFileExist`

```
GET https://www.kap.org.tr/tr/api/financialTable/checkFileExist/{year}/{quarter}
```

The site calls this before offering the download. It answers `200` with `[{"year": 2026, "period": 2}]` when a zip exists and `[]` when it does not.

Measured on 2026-10-29 for ten quarters from 2008/4 to 2027/1, it agreed with the download endpoint every time:

- 2009/1 to 2026/3: the check returned the quarter and the download returned a zip.
- 2008/4, 2026/4 and 2027/1: the check returned `[]` and the download returned `500` with `{"success": false, ...}`.

The earlier "unreliable" answers are best explained by what the check means: **a zip exists, not that the quarter is complete.** For example, 2026/3 already reports a file while most Q3 reports are still to come. Vigil does not depend on it (#39):

- The downloader just requests the zip; a `500` means there is no file.
- Completeness is judged against the disclosure list.

## Single-company download

```
GET https://www.kap.org.tr/tr/api/financialTable/listCompanyExcelMembers/{mkkMemberOid}/{year}/{quarter}
GET https://www.kap.org.tr/tr/api/home-financial/download-file/{mkkMemberOid}/{year}/{quarter}
```

Measured on 2026-11-16 (#164):

- Both take the company's **member id**, not its ticker: `listCompanyExcelMembers/KATMR/2026/2` answers `[]`.
- The list gives the company's statement files for the period: `mkkMemberOid`, `stockCode`, `pdOid` (the disclosure's `disclosureId`), `disclosureIndex`, `year`, `period`, `title`.
- The download is a zip, about 1 MB for KATMR 2026/2 (`2026-6 Aylik.zip`): the statement file `KATMR_1651411_2026_2.xls` and the footnote PDFs under `Dönem2Ekler/`. Names are UTF-8 (flag bit 11).
- **The statement's bytes differ from the bulk file's, its values do not.** KATMR's file is 1,384,985 bytes against 1,355,347 in the bulk zip; the difference is whitespace in the HTML, and all 386 parsed values, dates and labels are the same. So a company download after a bulk import of the same disclosure is stored as a second version with the same values.

**From a disclosure to a download** ([`resolve.ts`](../apps/server/src/resolve.ts), #202). The disclosure list gives everything the download needs: `mkkMemberOid`, `year` and `donem`.
- A company with several codes is one company. `stockCode` is `ATA, ATAYM`, and KAP names its file `ATA-ATAYM_1651692_2026_2.xls`: the codes joined by `-` in the list's order. The company code is the first, as the parser takes it from the file name.
- On 17.08.2026 all 72 `Finansal Rapor` disclosures resolved. 35 of them are in the local 2026/2 bulk files, and all 35 have exactly the file name's ticker group.
- Unresolved, with the reason: not a financial report, no year or period, a member id that is not 32 hex digits, no stock code, or a period that does not end before publication.
- **After a correction, only the correction is there.** RUBNS 2026/2 was corrected (1651540, `DUZENLENEN`): the list gives only 1651540, and the zip holds `RUBNS_1651540_2026_2.xls`. The corrected original can no longer be downloaded this way; keep it when it is first seen.

Code: [`company-download.ts`](../apps/server/src/company-download.ts). It retries a cut-off zip and keeps the complete members of the longest answer, as the bulk download does, and stores the statements as raw files with `report_stored` and the PDFs in `raw_attachments`.

## Corrections

A correction is a new disclosure: its own `disclosureIndex` and file name, `isChanged: "DUZENLENEN"`, and `relatedDisclosureOid` set to the `disclosureId` of the disclosure it corrects, which KAP then marks `DUZELTILEN`. Measured on RUBNS 2026/2 (#204):

- The original 1646921 was published on 10.08.2026 18:18:59, the correction 1651540 on 17.08.2026 20:12:56. The original stays in the disclosure list, marked `DUZELTILEN`, and its `relatedDisclosureOid` is null: only the correction points to the other.
- **Which version a download returns:** after a correction, both the single-company download and the quarter's zip give only the correction's file (see "Single-company download"). The original's file can only be kept if it was stored before.
- The original can be found with one request: the company's financial disclosures (`mkkMemberOid`, class `FR`) from the day after the period ended to the day of the correction. RUBNS's answer for 01.07–17.08.2026 has five disclosures, the original among them.
- On 17.08.2026, 2 of the day's 72 `Finansal Rapor` disclosures were corrections.

**In Vigil** ([`corrections.ts`](../apps/server/src/corrections.ts)): both files are kept in Zova under their own disclosure ids. After each poll, every new correction is linked to its original in the store's `corrections` table: by the original's oid when the collector recorded it too, otherwise with the request above. `reportVersions` gives a report's versions in order, the original first. An original that KAP's list does not have is recorded as not found and not asked for again.

## Disclosure list

```
POST https://www.kap.org.tr/tr/api/disclosure/list/main
Content-Type: application/json

{"fromDate": "17.08.2026", "toDate": "17.08.2026", "disclosureTypes": ["FR"], "memberTypes": [], "mkkMemberOid": null}
```

This is the list behind KAP's home page and disclosure search. Measured on 2026-10-29 (#40):

| Field | Required | Meaning |
|---|---|---|
| `fromDate`, `toDate` | yes | `DD.MM.YYYY`, inclusive. **At most 90 days apart**: `01.07.2026`–`29.09.2026` works, `01.07.2026`–`30.09.2026` fails. The site's own "six months" check is client-side only. |
| `memberTypes` | yes | `[]` for all member types |
| `disclosureTypes` | no | `null` for all; `["FR"]` for disclosures of class `FR` (financial reports, plus related notices such as responsibility statements and activity reports) |
| `mkkMemberOid` | no | one company, e.g. KATMR is `4028e4a14184e9cf01419c001e945a74` (from `mkkMemberOid` in any of its disclosures) |

**Errors.** A missing required field, another date format (`2026-08-17`) or a range over 90 days answers `500` with `{"success": false, "errorMessage": "HTTP 400 - "}`. This is the "HTTP 400" seen during prototyping, when the body was empty.

**Response.** The response is a JSON array of `{"disclosureBasic": {...}, "disclosureDetail": {...}}`, newest first, with no paging. No cap on the number of results was seen: 16,815 disclosures came back in one response for August–September 2026 (16.8 MB, about 6 s). `Accept-Language` does not change the content. Useful fields in `disclosureBasic`:

| Field | Example | Notes |
|---|---|---|
| `disclosureIndex` | `1651411` | **The `disclosure_id` in bulk file names.** All 778 files of the 2026/2 zip were found this way. |
| `publishDate` | `17.08.2026 19:05:18` | Publication time (Istanbul). Decision 0002 orders versions by disclosure id because this was not known. |
| `stockCode` | `KATMR`, `TEB, TEBNK` | Can list several codes |
| `mkkMemberOid` | | Stable company id |
| `title`, `summary` | `Finansal Rapor` | The statements themselves have the title `Finansal Rapor` |
| `year`, `donem`, `period` | `2026`, `2`, `3AB` | Report year and quarter |
| `isChanged` | `null`, `DUZELTILEN`, `DUZENLENEN` | `DUZELTILEN`: this disclosure was later corrected. `DUZENLENEN`: this disclosure is a correction of `relatedDisclosureOid`. |
| `isLate` | `true` | Filed after the deadline |

**Politeness.** No rate limit or blocking was seen over about 40 requests spaced one to three seconds apart. The responses set bot-protection cookies (`AGVY-Cookie`), so:

- send one request at a time, at least a second apart;
- query one day or one month rather than repeating large ranges;
- cache the results: a past day's list does not change except through new corrections, which appear as new disclosures.

**Client** (#163): [`disclosures.ts`](../apps/server/src/disclosures.ts) asks for a range in windows of at most 90 days, reads the fields above (and `disclosureId`, the id a correction's `relatedDisclosureOid` points to), and caches windows that ended before today (Istanbul). `bun run disclosures 2026 2` prints a period's `Finansal Rapor` count with its corrections: 999 for 2026/2 on 2026-11-16, 17 of them corrected later.

Before new companies' reports are processed (#532), the server asks for the days on which the reports of their newest quarter are published: from the day after the quarter for 270 days, up to today, and at most four windows. All 1,516 files of the 2025/2 and 2026/2 zips were published within that time (the last one 262 days after the quarter). The refresh after the run (#399) asks only for the days of reports that were not in that answer; the daily one reads all of them again.

The server enforces these rules in `apps/server/src/kap.ts` (#199): every request to KAP goes through one queue, at least `MIN_INTERVAL_MS` apart, with at most `MAX_ATTEMPTS` tries on network errors, 429 and 5xx. They are constants, not settings (decision 0008).

## Sectors

`GET https://www.kap.org.tr/tr/Sektorler` (checked 01.11.2026) is the only place found with KAP's sector classification. There is no documented API: the classification is embedded in the page as escaped JSON, two records per company:

```json
{"mainSectorName": "İMALAT", "mainSectorOid": "33E5FED802F600EAE0530A4A622B2AEA", "mainSectorNo": "003000.",
 "mkkMemberOid": "4028e4a14184e9cf01419c001e945a74", "stockCode": "KATMR", "title": "KATMERCİLER ...", "kapTypes": ["IGS"]}
{"sectorName": "METAL EŞYA MAKİNE ELEKTRİKLİ CİHAZLAR VE ULAŞIM ARAÇLARI", "sectorOid": "33E5FED803B300EAE0530A4A622B2AEA",
 "sectorNo": "003000.008000.", "mkkMemberOid": "4028e4a14184e9cf01419c001e945a74", "stockCode": "KATMR", ...}
```

- 626 companies, 15 main sectors, 48 sub-sectors. All are listed companies (`kapTypes` contains `IGS`).
- Match by `mkkMemberOid`: the ticker on the page can differ from the file name (Kardemir was `KRDMD` here on 01.11.2026 and `KRDMA, KRDMB, KRDMD` on 16.11.2026, `KRDMA-KRDMB-KRDMD` in file names).
- Sector numbers are not always well formed: on 16.11.2026, 10 sub-sectors of `MALİ KURULUŞLAR` had numbers such as `008000 081300.` instead of `008000.081300.`. Vigil keeps them as given and groups by the sector's name and oid.
- Companies that file statements only because they issue debt are not on the page: in 2026/2, 49 general-template filings, 22 of them lease certificate issuers (`Varlık Kiralama`). Their company summary page (`/tr/sirket-bilgileri/ozet/{mkkMemberOid}`) has no sector either.
- Holdings are all under `MALİ KURULUŞLAR` → `HOLDİNGLER VE YATIRIM ŞİRKETLERİ`, industrial and investment holdings alike.

**Client** (#295): [`sectors.ts`](../apps/server/src/sectors.ts) reads the page through the KAP client at most once a day (`bun run sectors`) and keeps every reading in Zova with its time; the same classification is stored once, with the page it was first read from. It fails, and keeps the last good reading, if it finds no records, fewer than 500 companies, a sub-sector without a main sector, or two different records for one company.

How Vigil uses it: decisions [0016](decisions/0016-sector-comparison-groups.md) and [0017](decisions/0017-company-type-from-kap-sectors.md).

## File name

```
{TICKER-GROUP}_{disclosure_id}_{year}_{quarter}.xls
KATMR_1651411_2026_2.xls
ADB-ADBNK_1652729_2026_2.xls
```

`TICKER-GROUP` is one ticker or several joined by `-` (24 of 246 files). The first part is used as the company code. `disclosure_id` is the KAP disclosure number and identifies the filing.

## Encoding

Despite the `.xls` extension, files are **UTF-8 HTML** (Excel-flavoured, `Generator: Microsoft Excel 11`). The charset is declared in an unusual way (`<meta http-equiv="Content-Type" content="text/html;" charset="utf-8">`); browsers still pick it up, so a copy renamed to `.html` opens fine.

## File header

Before the tables, the file states:

| Field | Example | Notes |
|---|---|---|
| Company name | `KATMERCİLER ARAÇ ÜSTÜ EKİPMAN SANAYİ VE TİCARET A.Ş.` | |
| `Gönderim Tarihi` | `17.08.2026 19:05:18` | Publication time, Istanbul. Not in the header table: a `<div>` reading `Gönderim Tarihi:17.08.2026 19:05:18`, after the `Finansal Rapor` title. Present in all 1,577 files of 2026/1–2026/3 and equal to `publishDate` in the disclosure list for all 778 of 2026/2. The parser stores it as `published_at` and fails without it; versions in one report period are ordered by it (#157). |
| `Bildirim Tipi` | `FR` | |
| `Yıl` | `2026` | Report year |
| `Periyot` | `2` | Report quarter. Does not tell the period for special fiscal years; use column header dates. |
| `Sunum Para Birimi` | `TL`, `1.000 TL`, `1.000.000 TL` | Reporting unit: 187, 44 and 15 files. A company can change it between quarters (ALBRK: `1.000 TL` in 2026/1, `1.000.000 TL` in 2026/2) |
| `Finansal Tablo Niteliği` | `Konsolide` | All 246 files in the sample |

## Tables

Each statement is a `<table>` whose class contains `tbl_{family}_role_{code}`, e.g. `tbl_general_role_310003`.

### Template families

| Family | Tables in sample | Used by |
|---|---|---|
| `general` | 928 | Industrial, trade and service companies |
| `banks` | 84 | Banks |
| `finance` | 48 | Leasing, factoring and other finance companies |
| `holding` | 25 | Holding companies |
| `insurance` | 20 | Insurers |

`par-banks` (participation banks) is used only by ALBRK in 2026/1–2026/3, for its consolidated and solo filings. Its role codes differ from `banks` (`210013`, `210501`, `310019`, `420005`, `510009`, `610005`), but the layout is the same: a TP / YP / Toplam balance sheet with six columns. It is the only family name with a hyphen. The parser knows these six families and stops with an error naming any other (#124). Row meanings differ between families: row 58 is discontinued operations in `general`, deferred tax in `holding`, and a life technical expense in `insurance`.

### Role codes

The first two digits of the six-digit role code give the statement:

| Prefix | Statement | Tables in sample |
|---|---|---|
| `21` | Balance sheet | 268 (banks have two) |
| `31` | Income statement | 246 |
| `41` | Other comprehensive income (one holding filing, SAHOL) | 1 |
| `42` | Other comprehensive income | 98 |
| `51` | Cash flow, direct method | 28 |
| `52` | Cash flow, indirect method | 218 |
| `61` | Statement of changes in equity | 246 |

Within a family the code can differ by filing: the general income statement appears as `310003`, `310000` or `310002`, and a company can switch codes between quarters (MSY: `banks_role_310016` → `310017`, see #31).

## Rows

- A row is `<tr class="{family}_role_{code}-row-{n} ...">`, e.g. `general_role_310003-row-42`.
- The Turkish label sits in a nested table inside the first cells, in a `div` with class `content-tr`. A row's cells therefore span a nested `</tr>`; split rows on the next `<tr class="..._role_...-row-...">`, not on the first `</tr>`.
- Row numbers are not stable across families or codes, and **not always within one role code either**: in ALBRK's `par-banks_role_210013`, total liabilities is row 91 in 2026/1 and row 94 in 2026/2, because three rows were added above it. Match rows by label as well as number.

## Value cells

- A value cell is `<td class="taxonomy-context-value col-order-class-N ...">`.
- **The value is the number shown in the cell**, **unscaled**: `39.369` is `39369`; multiply by the reporting unit (`1`, `1,000`, `1,000,000`) to get TL. The format is always `-?\d{1,3}(\.\d{3})*` (`.` thousands separator, leading `-`); anything else is an error (decision [0005](decisions/0005-visible-text-is-the-value.md)).
- **Do not use the `title` attribute.** It agrees with the shown number in 99.98% of cells, but not always: in 2026/1–2026/3 it holds another number in 166 cells (AVHOL 2026/1: 468,518,587 against a shown 465,518,587), sits on the neighbouring row in others (ZOREN 2026/2: row 140's `title` is the number shown in row 141), and is missing entirely in YONGA 2026/2. In 2026/1–2, reading `title` caused 6 of the 11 failing files (9 of 14 failed checks); reading the text adds no new failure (#148).
- **An empty cell shows nothing.** It may still carry a `title` (46 cells); treat it as empty. Read each cell only inside its own `<td>...</td>`; searching forward from the cell start picks up the next cell's value (this is the column-shift bug, #14).
- No decimal values were found in the 2026/2 sample.

### Columns

Value columns start at `col-order-class-4` and follow the headers from left to right. Headers are `<td class="context-header">` cells; a header shown on two lines is one cell split by `<br>` (e.g. `Önceki Dönem<br>01.01.2025 - 30.06.2025`).

| Table | Columns | Meaning |
|---|---|---|
| General balance sheet | 4, 5 (6) | current period end, prior year end; a 6th column means restated comparatives (3 files in sample) |
| General income statement | 4–7 | current cumulative, prior cumulative, current 3-month, prior 3-month (3-month columns only in Q2/Q3) |
| General cash flow | 4, 5 | current cumulative, prior cumulative (always cumulative) |
| Bank / finance balance sheet | 4–9 | current TP, YP, Total; prior TP, YP, Total. Two header rows: period over `TP` / `YP` / `Toplam` |
| Bank / finance income statement | 4–7 | as general |
| Statement of changes in equity | up to 52 | one column per equity component |

A bank or finance balance sheet can have a third period, `Bir Önceki Dönem 31.12.2024`, with restated comparatives in columns 10–12 (TP, YP, Toplam). In 2026/1–2026/2 only EXIMB (both quarters) and VDFAS (2026/2) have it, the same case as the general template's column 6 (BIOEN). The parser maps one TP / YP / Toplam group per period header, so every value in 2026/1–2026/3 has a period (#125).

## Periods

Read periods from the header dates (`01.01.2026 - 30.06.2026`, or a single date for balance sheets), never from `Periyot` or the quarter in the file name. Special fiscal periods exist: MAVI's 2026/2 covers `01.02.2026 - 31.07.2026`, its balance sheet is at `31.07.2026` against `31.01.2026`, and its three-month columns are May–July.

The parser (#36):

- gives every column and every value `period_start` and `period_end` from its header; a balance sheet column has only `period_end`;
- sets the period type from the dates: one date is `POINT_IN_TIME` (`_TP` / `_YP` for currency parts), a span of at most 100 days is `Q_STANDALONE`, a longer one `YTD_CUMULATIVE`. A first-quarter cumulative column is therefore `Q_STANDALONE`;
- records the filing's reporting period (the earliest-starting current-period span) and whether it covers as many quarters as the file name says. The data quality report lists filings where it does not, filings without header dates and fiscal years that do not start on 1 January.

In 2026/2 every value has header dates and every filing's period matches its file name; MAVI is the only special fiscal period.

Under IAS 29 (TMS 29), every report restates its comparative columns in the purchasing power of its own period end, so the same period appears with different values in different reports (see `docs/SCHEMA.md`).
