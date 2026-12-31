# Vigil UI Wireframes

Wireframes for the four core views of the local web interface (`apps/web`, issue #79).

## Design Principles

- **Neutral wording (`docs/legal.md`)**: Turkish UI uses *bulgu* and *değişim*, never *sinyal*, *uyarı*, or directive advice. No prices or portfolio features.
- **Period clarity**: 3-month (*3 Aylık*) and cumulative (*Kümülatif*) columns and badges use distinct visual styles so quarterly figures are never misread as year-to-date totals.
- **Honest gaps (*Hesaplanamaz*)**: Missing or unsupported metrics are explicitly shown as *Hesaplanamaz* with the reason and required data—never rendered as `0` or blank.
- **Persistent disclaimer**: Every screen includes the non-advice legal disclaimer footer linking to `/metodoloji`.

## 1. Finding List (`/bulgular`)

Filters (rule, template, quarter, sort) live in the URL; includes neutral headlines, empty-quarter state, pagination, and disclaimer.

![Finding list wireframe](./01-finding-list.svg)

Since #535 the page opens on the latest quarter and has one group per rule instead of the single table shown here: each rule measures size in its own unit, so findings are ordered within a rule only.

## 2. Company Page (`/sirketler/[code]`)

Company header with data quality badge and report selector, visually distinct 3-month vs. cumulative toggle, statement tabs (*Bilanço*, *Gelir tablosu*, *Nakit akışı*) with clickable `SourcedValue` popovers, and metrics panel showing explicit *Hesaplanamaz* states. The selected tab and view are kept in the URL as `?tablo=bilanco|gelir|nakit&gosterim=3ay|kumulatif`.

![Company page wireframe](./02-company-page.svg)

## 3. Finding Card (`/bulgular/[id]`)

Full verification view: factual headline, linked rule code and definition version, step-by-step calculation (`Hesaplama`), inputs table with KAP disclosure/row/column sources (`Girdiler`), thresholds with config version (`Eşikler`), and methodology link.

![Finding card wireframe](./03-finding-card.svg)

## 4. First-Run Setup (`/kurulum`)

Shown when the local archive is empty: quarter checkboxes with estimated disk usage, free space indicator, live SSE download progress per quarter, and transition to `/bulgular`.

![First-run setup wireframe](./04-first-run.svg)

Numbers taken from real filings (KATMR, PATEK and BIOEN 2026/2) match those filings, so a wireframe can also be read as a worked example.
