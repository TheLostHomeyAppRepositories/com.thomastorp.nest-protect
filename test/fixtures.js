'use strict';

// Topaz buckets in the shape Nest sends them, with made-up values. Fields we do
// not use are included: that way the tests catch it if a future change suddenly
// starts reading something that is not there on all models.
//
// The three cover the differences: a wired Topaz-2.7 with motion sensing, a battery
// Topaz-2.33 without, and one with a lower voltage and no name.

// Wired, with auto_away set.
const WIRED_HALLWAY = {
  object_key: 'topaz.18B4300000000001',
  object_revision: 612,
  object_timestamp: 1786400000000,
  value: {
    auto_away: true,
    auto_away_decision_time_secs: 600,
    home_away_input: false,
    battery_health_state: 0,
    battery_level: 5240,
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
    description: 'Upstairs',
    device_locale: 'nb_NO',
    heat_status: 0,
    hushed_state: false,
    last_audio_self_test_end_utc_secs: 1785500000,
    latest_manual_test_cancelled: false,
    latest_manual_test_end_utc_secs: 1786000020,
    latest_manual_test_start_utc_secs: 1786000000,
    line_power_present: true,
    model: 'Topaz-2.7',
    removed_from_base: false,
    replace_by_date_utc_secs: 1821855600,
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
  object_revision: 23894,
  object_timestamp: 1786390000000,
  value: {
    auto_away: true,
    auto_away_decision_time_secs: 600,
    home_away_input: false,
    battery_health_state: 0,
    battery_level: 5170,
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
    description: 'Pantry',
    device_locale: 'nb_NO',
    heat_status: 0,
    hushed_state: false,
    last_audio_self_test_end_utc_secs: 1785500007,
    latest_manual_test_cancelled: false,
    latest_manual_test_end_utc_secs: 1786000031,
    latest_manual_test_start_utc_secs: 1786000003,
    line_power_present: false,
    model: 'Topaz-2.33',
    removed_from_base: false,
    replace_by_date_utc_secs: 1979881200,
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

// Lowest voltage of the three, and without `description`: Nest leaves the name empty
// when the room is picked from the built-in list instead of typed in.
const BATTERY_OFFICE = {
  object_key: 'topaz.18B4300000000003',
  object_revision: -13206,
  object_timestamp: 1786300000000,
  value: {
    auto_away: true,
    battery_health_state: 0,
    battery_level: 5040,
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

// Made-up room names in the shape of the where bucket, mixing custom and built-in
// rooms. There is no structure bucket here: it contains address and coordinates.
const WHERE_BUCKET = {
  object_key: 'where.11111111-2222-3333-4444-555555555555',
  object_revision: 12,
  object_timestamp: 1786400000000,
  value: {
    wheres: [
      { name: 'Front Door', where_id: 'aaaaaaaa-0001-0001-0001-000000000004' },
      { name: 'Utility Room', where_id: 'aaaaaaaa-0001-0001-0001-000000000002' },
      { name: 'Pantry', where_id: 'aaaaaaaa-0001-0001-0001-000000000003' },
      { name: 'Study', where_id: 'aaaaaaaa-0001-0001-0001-000000000001' },
      { name: 'Family Room', where_id: 'aaaaaaaa-0001-0001-0001-000000000005' },
      { name: 'Workshop', where_id: 'aaaaaaaa-0001-0001-0001-000000000006' },
      { name: 'Loft', where_id: 'aaaaaaaa-0001-0001-0001-000000000007' },
      { name: 'Entryway', where_id: '00000000-0000-0000-0000-000100000000' },
      { name: 'Basement', where_id: '00000000-0000-0000-0000-000100000001' },
      { name: 'Hallway', where_id: '00000000-0000-0000-0000-000100000002' },
      { name: 'Master Bedroom', where_id: '00000000-0000-0000-0000-000100000005' },
      { name: 'Kitchen', where_id: '00000000-0000-0000-0000-00010000000a' },
      { name: 'Guest Room', where_id: '00000000-0000-0000-0000-00010000001a' },
    ],
  },
};

// The alarm states are constructed from the quiet buckets. We only change the status
// field and leave the rest of the bucket: that is what Nest does when there is a fire.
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
