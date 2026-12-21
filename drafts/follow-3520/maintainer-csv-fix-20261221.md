# Maintainer CSV boundary fix

Maintainer feedback on December 21, 2026 identified a regression where a timestamp carried as a string value was localized in Chinese rendered reports and then exported as a localized date. The underlying `Date` value path already preserved the instant.

The follow-up changes preserve ISO instants for both string and `Date` values in the rendered DataTable report path and in the Web DOM capture attribute. String values are promoted only when the displayed cell contains a clock time. Date-only string values remain date-only exports, and numeric values are not interpreted as timestamps.

Regression coverage uses the same timestamp under `zh-CN` and `zh-TW`, plus the existing daily-bar case. The focused result, datetime, change-basis, and disclosure tests pass together.
