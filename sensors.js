// Quy đổi tín hiệu cảm biến MQ sang nồng độ ƯỚC LƯỢNG và chỉ số chất lượng không khí trong nhà.
// Các hằng số mạch và đường cong phải khớp với IoT/IoTAirQuality/include/calibration.h.
//
// Nguyên lý: cảm biến MQ là một điện trở Rs thay đổi theo nồng độ khí, mắc nối tiếp điện trở tải RL
// trên nguồn Vc. Điện áp ra V_out = Vc · RL / (Rs + RL)  =>  Rs/RL = (Vc − V_out) / V_out.
// Nồng độ theo đường cong datasheet dạng lũy thừa: ppm = a · (Rs/R0)^b, với R0 là Rs ở điều kiện
// chuẩn, đo khi hiệu chuẩn. Vì Rs và R0 đều tính theo đơn vị RL nên giá trị RL thật không cần biết.
//
// Hạn chế (ghi vào báo cáo): hệ số a, b lấy từ thư viện cộng đồng MQUnifiedsensor (khớp đường cong
// datasheet Hanwei), chưa kiểm chứng độc lập; bỏ qua ảnh hưởng nhiệt độ/độ ẩm (datasheet đo ở
// 20 °C, 65 %RH); MQ-135 nhạy với nhiều khí nên "CO2 tương đương" chỉ là ước lượng.

const CIRCUIT = {
  vcMv: 5000,        // điện áp cấp cho module MQ (5 V từ USB)
  dividerRatio: 1.5, // cầu phân áp 1k/2k trước chân ADC: V_out = V_adc × (1k + 2k) / 2k
  adcMaxMv: 2500,    // ESP32-C3, suy giảm 11 dB: đo chính xác 0–2500 mV (tài liệu Espressif)
};

const CURVES = {
  mq135_co2: { a: 110.47, b: -2.862 }, // MQ-135, đường CO2
  mq2_lpg: { a: 574.25, b: -2.222 },   // MQ-2, đường LPG
};

const MQ2_CLEAN_AIR_RATIO = 9.83; // Rs/R0 của MQ-2 trong không khí sạch (datasheet)
const CO2_OUTDOOR_PPM = 425;      // CO2 ngoài trời dùng làm mốc khi hiệu chuẩn MQ-135
const LPG_LEL_PPM = 18000;        // LEL giả định 1,8 % thể tích cho LPG (propan 2,1 %, n-butan 1,6 % theo NIOSH; xem thresholds.js)

// Rs/RL từ điện áp đo được tại chân ADC (mV). null nếu không có dữ liệu hoặc ngoài khoảng.
function rsOverRl(adcMv) {
  if (typeof adcMv !== 'number' || adcMv <= 0) return null;
  const vout = adcMv * CIRCUIT.dividerRatio;
  if (vout >= CIRCUIT.vcMv) return null;
  return (CIRCUIT.vcMv - vout) / vout;
}

function ppmFromRatio(ratio, curve) {
  return curve.a * Math.pow(ratio, curve.b);
}

// R0 (đơn vị RL) từ Rs đo trong không khí sạch
function r0FromCleanAirMq135(rs) {
  // Chọn R0 sao cho ở không khí sạch đường CO2 cho đúng CO2_OUTDOOR_PPM
  const ratioClean = Math.pow(CO2_OUTDOOR_PPM / CURVES.mq135_co2.a, 1 / CURVES.mq135_co2.b);
  return rs / ratioClean;
}
function r0FromCleanAirMq2(rs) {
  return rs / MQ2_CLEAN_AIR_RATIO;
}

// Chỉ số IAQ ước lượng 0–500 theo CO2 tương đương, dùng thang 6 mức và màu của VN_AQI.
// Mốc nồng độ:
//   1000 ppm: giới hạn CO2 của TCVN 13521:2022 (nhà ở, trung bình 24 h)
//   2000 ppm: Umweltbundesamt (Đức): trên 2000 ppm "không chấp nhận được" về vệ sinh
//   5000 ppm: OSHA PEL (trung bình 8 h nơi làm việc)
//   40000 ppm: NIOSH IDLH
//   700 và 1500 ppm: mốc trung gian do đề tài chọn (giữa các mốc trên), không phải tiêu chuẩn.
const IAQ_BANDS = [
  { cLo: 0, cHi: 700, iLo: 0, iHi: 50, level: 'Tốt', color: '#00e400' },
  { cLo: 700, cHi: 1000, iLo: 50, iHi: 100, level: 'Trung bình', color: '#ffff00' },
  { cLo: 1000, cHi: 1500, iLo: 100, iHi: 150, level: 'Kém', color: '#ff7e00' },
  { cLo: 1500, cHi: 2000, iLo: 150, iHi: 200, level: 'Xấu', color: '#ff0000' },
  { cLo: 2000, cHi: 5000, iLo: 200, iHi: 300, level: 'Rất xấu', color: '#8f3f97' },
  { cLo: 5000, cHi: 40000, iLo: 300, iHi: 500, level: 'Nguy hại', color: '#7e0023' },
];

function iaqFromCo2(ppm) {
  if (typeof ppm !== 'number' || !Number.isFinite(ppm)) return null;
  const c = Math.max(ppm, CO2_OUTDOOR_PPM);
  const band = IAQ_BANDS.find((b) => c <= b.cHi) || IAQ_BANDS[IAQ_BANDS.length - 1];
  const cc = Math.min(c, band.cHi);
  const lo = band === IAQ_BANDS[0] ? CO2_OUTDOOR_PPM : band.cLo; // mức nền ngoài trời = chỉ số 0
  const index = Math.round(band.iLo + ((band.iHi - band.iLo) * (cc - lo)) / (band.cHi - lo));
  return { index, level: band.level, color: band.color };
}

const round = (v, d = 0) => (v == null ? null : Number(v.toFixed(d)));

// Tính các giá trị ước lượng cho một dòng số đo, dựa vào R0 của thiết bị.
// Trả null cho phần chưa tính được (chưa hiệu chuẩn hoặc dữ liệu cũ không có mV).
function derive(reading, device) {
  const out = {
    calibrated: Boolean(device && device.r0_mq2 > 0 && device.r0_mq135 > 0),
    co2_ppm: null, iaq_index: null, iaq_level: null, iaq_color: null,
    lpg_ppm: null, lel_percent: null,
    mq135_saturated: reading.mq135_mv != null && reading.mq135_mv >= CIRCUIT.adcMaxMv * 0.98,
    mq2_saturated: reading.mq2_mv != null && reading.mq2_mv >= CIRCUIT.adcMaxMv * 0.98,
  };
  const rs135 = rsOverRl(reading.mq135_mv);
  if (device && device.r0_mq135 > 0 && rs135 != null) {
    out.co2_ppm = round(ppmFromRatio(rs135 / device.r0_mq135, CURVES.mq135_co2));
    const iaq = iaqFromCo2(out.co2_ppm);
    out.iaq_index = iaq.index; out.iaq_level = iaq.level; out.iaq_color = iaq.color;
  }
  const rs2 = rsOverRl(reading.mq2_mv);
  if (device && device.r0_mq2 > 0 && rs2 != null) {
    out.lpg_ppm = round(ppmFromRatio(rs2 / device.r0_mq2, CURVES.mq2_lpg));
    out.lel_percent = round((out.lpg_ppm / LPG_LEL_PPM) * 100, 2);
  }
  return out;
}

module.exports = {
  CIRCUIT, CURVES, MQ2_CLEAN_AIR_RATIO, CO2_OUTDOOR_PPM, LPG_LEL_PPM, IAQ_BANDS,
  rsOverRl, ppmFromRatio, r0FromCleanAirMq135, r0FromCleanAirMq2, iaqFromCo2, derive,
};
