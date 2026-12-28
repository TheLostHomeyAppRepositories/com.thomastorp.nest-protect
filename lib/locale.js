'use strict';

// Date format for the timestamps in the device settings. Homey only gives the
// language, not the region, so each language gets the region most users have.
// Arabic gets Western digits, which the rest of the app uses.
const DATE_LOCALES = {
  en: 'en-GB',
  nl: 'nl-NL',
  de: 'de-DE',
  fr: 'fr-FR',
  it: 'it-IT',
  sv: 'sv-SE',
  no: 'nb-NO',
  es: 'es-ES',
  da: 'da-DK',
  ru: 'ru-RU',
  pl: 'pl-PL',
  ko: 'ko-KR',
  ar: 'ar-u-nu-latn',
};

function dateLocale(language) {
  return DATE_LOCALES[language] || DATE_LOCALES.en;
}

function formatWhen(value, language, timeZone) {
  if (!value) return '—';
  return new Date(value).toLocaleString(dateLocale(language), {
    dateStyle: 'short', timeStyle: 'short', timeZone,
  });
}

module.exports = { DATE_LOCALES, dateLocale, formatWhen };
