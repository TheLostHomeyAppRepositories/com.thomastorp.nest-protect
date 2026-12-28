'use strict';

// Real topaz buckets, captured from a running Homey on 15 August 2026. Kept
// verbatim as Nest delivered them, including fields we do not use: that way the
// tests catch it if a future change suddenly starts reading something that
// is not there on all models.
//
// The three were chosen because they cover the differences: a wired Topaz-2.7 with
// motion sensing, a battery Topaz-2.33 without, and the one with the lowest voltage.

// Wired. Note auto_away: true, that is, nobody present.
const WIRED_HALLWAY = {
  object_key: 'topaz.18B4300000000001',
  object_revision: 644,
  object_timestamp: 1786829886456,
  value: {
    auto_away: true,
    auto_away_decision_time_secs: 600,
    home_away_input: false,
    battery_health_state: 0,
    battery_level: 5257,
    capability_level: 2,
    co_status: 0,
    component_als_test_passed: true,
    component_buzzer_test_passed: true,
    component_co_test_passed: true,
    component_heat_test_passed: false,
    component_hum_test_passed: true,
    component_led_test_passed: true,
    component_pir_test_passed: true,
    component_smoke_test_passed: true,
    component_speaker_test_passed: true,
    component_temp_test_passed: true,
    component_us_test_passed: false,
    component_wifi_test_passed: true,
    description: 'Utenfor Soverom',
    device_locale: 'nb_NO',
    heat_status: 0,
    hushed_state: false,
    last_audio_self_test_end_utc_secs: 1785070104,
    latest_manual_test_cancelled: false,
    latest_manual_test_end_utc_secs: 1785605613,
    latest_manual_test_start_utc_secs: 1785605597,
    line_power_present: true,
    model: 'Topaz-2.7',
    removed_from_base: false,
    replace_by_date_utc_secs: 1815289200,
    serial_number: '06CA01AC00000001',
    smoke_status: 0,
    software_version: '5.0rc38',
    structure_id: '11111111-2222-3333-4444-555555555555',
    wifi_ip_address: '192.168.1.11',
    where_id: '00000000-0000-0000-0000-000100000002',
    wifi_mac_address: '18b430000001',
    wired_or_battery: 0,
  },
};

// Battery powered. line_power_present is false even though the device is healthy.
const BATTERY_KITCHEN = {
  object_key: 'topaz.18B4300000000002',
  object_revision: 24721,
  object_timestamp: 1786813131219,
  value: {
    auto_away: true,
    auto_away_decision_time_secs: 600,
    home_away_input: false,
    battery_health_state: 0,
    battery_level: 5187,
    capability_level: 2,
    co_status: 0,
    component_als_test_passed: true,
    component_buzzer_test_passed: true,
    component_co_test_passed: true,
    component_heat_test_passed: false,
    component_hum_test_passed: true,
    component_led_test_passed: true,
    component_pir_test_passed: true,
    component_smoke_test_passed: true,
    component_speaker_test_passed: true,
    component_temp_test_passed: true,
    component_us_test_passed: false,
    component_wifi_test_passed: true,
    description: 'Matbod',
    device_locale: 'nb_NO',
    heat_status: 0,
    hushed_state: false,
    last_audio_self_test_end_utc_secs: 1785070108,
    latest_manual_test_cancelled: false,
    latest_manual_test_end_utc_secs: 1785605621,
    latest_manual_test_start_utc_secs: 1785605598,
    line_power_present: false,
    model: 'Topaz-2.33',
    removed_from_base: false,
    replace_by_date_utc_secs: 1976857200,
    serial_number: '06AA01AC00000002',
    smoke_status: 0,
    software_version: '5.0rc38',
    structure_id: '11111111-2222-3333-4444-555555555555',
    wifi_ip_address: '192.168.1.12',
    where_id: '00000000-0000-0000-0000-00010000000a',
    wifi_mac_address: 'cca7c1000002',
    wired_or_battery: 1,
  },
};

// Lowest voltage of the seven, and without `description`: Nest leaves the name empty
// when the room is picked from the built-in list instead of typed in.
const BATTERY_OFFICE = {
  object_key: 'topaz.18B4300000000003',
  object_revision: -14474,
  object_timestamp: 1786714949207,
  value: {
    auto_away: true,
    battery_health_state: 0,
    battery_level: 5031,
    co_status: 0,
    component_co_test_passed: true,
    component_smoke_test_passed: true,
    component_wifi_test_passed: true,
    heat_status: 0,
    hushed_state: false,
    line_power_present: false,
    model: 'Topaz-2.33',
    removed_from_base: false,
    serial_number: '06AA01AC00000003',
    smoke_status: 0,
    software_version: '5.0rc38',
    where_id: 'aaaaaaaa-0001-0001-0001-000000000001',
    wifi_ip_address: '192.168.1.13',
    wired_or_battery: 1,
  },
};

// The room names, taken verbatim from the where bucket of a test installation. Note the
// mix: rooms the owner created are Norwegian, Nest's built-in ones are English. The
// structure bucket is deliberately left out: it contains address and coordinates.
const WHERE_BUCKET = {
  object_key: 'where.11111111-2222-3333-4444-555555555555',
  object_revision: 12,
  object_timestamp: 1786829886456,
  value: {
    wheres: [
      { name: 'Inngangsdør', where_id: 'aaaaaaaa-0001-0001-0001-000000000004' },
      { name: 'Teknisk rom', where_id: 'aaaaaaaa-0001-0001-0001-000000000002' },
      { name: 'Matbod', where_id: 'aaaaaaaa-0001-0001-0001-000000000003' },
      { name: 'Kontor', where_id: 'aaaaaaaa-0001-0001-0001-000000000001' },
      { name: 'Stue & Kjøkken', where_id: 'aaaaaaaa-0001-0001-0001-000000000005' },
      { name: 'Garasje', where_id: 'aaaaaaaa-0001-0001-0001-000000000006' },
      { name: 'Soverom', where_id: 'aaaaaaaa-0001-0001-0001-000000000007' },
      { name: 'Entryway', where_id: '00000000-0000-0000-0000-000100000000' },
      { name: 'Basement', where_id: '00000000-0000-0000-0000-000100000001' },
      { name: 'Hallway', where_id: '00000000-0000-0000-0000-000100000002' },
      { name: 'Master Bedroom', where_id: '00000000-0000-0000-0000-000100000005' },
      { name: 'Kitchen', where_id: '00000000-0000-0000-0000-00010000000a' },
      { name: 'Guest Room', where_id: '00000000-0000-0000-0000-00010000001a' },
    ],
  },
};

// None of the seven devices has ever been in alarm while we have been logging, so
// the alarm states have to be constructed. We only change the status field and leave
// the rest of the bucket: that is exactly what Nest does when there is a fire.
function withStatus(bucket, changes) {
  return {
    ...bucket,
    object_revision: (bucket.object_revision || 0) + 1,
    value: { ...bucket.value, ...changes },
  };
}

module.exports = {
  WIRED_HALLWAY,
  BATTERY_KITCHEN,
  BATTERY_OFFICE,
  WHERE_BUCKET,
  withStatus,
};
