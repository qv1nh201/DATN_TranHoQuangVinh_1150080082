#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <math.h>
#include <algorithm>
#include "esp_system.h"
#include "DHT.h"

// 1. Cấu hình Wi-Fi & IP Máy tính Server: đặt trong include/secrets.h (không commit).
//    Tạo file đó bằng cách sao chép include/secrets.example.h rồi điền giá trị thật.
#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "Thieu include/secrets.h: sao chep include/secrets.example.h thanh secrets.h roi dien Wi-Fi va SERVER_URL"
#endif

// Hằng số đo lường, R0 và ngưỡng cảnh báo tại chỗ (khớp sensors.js / thresholds.js phía server)
#include "calibration.h"

// 2. Khai báo chân GPIO
// LƯU Ý ESP32-C3: GPIO 18 & 19 là 2 chân USB CDC phần cứng. TUYỆT ĐỐI KHÔNG DÙNG CHO CÒI/LED!
#define DHTPIN       4     // Chân DATA của DHT22
#define DHTTYPE      DHT22
#define MQ2_PIN      0     // ADC1_CH0 (qua cầu phân áp 1k/2k)
#define MQ135_PIN    1     // ADC1_CH1 (qua cầu phân áp 1k/2k)
#define BUZZER_PIN   5     // ⚡ ĐÃ ĐỔI TỪ 18 SANG 5 (Để tránh sập/ngắt cổng COM USB Serial)
#define LED_RED      7     // Chân LED Đỏ
#define LED_GREEN    8    // Chân LED Xanh

DHT dht(DHTPIN, DHTTYPE);

// Gửi qua internet (SERVER_URL bắt đầu bằng https://): dùng TLS, kiểm tra chứng chỉ server bằng
// bộ chứng chỉ gốc (Mozilla) có sẵn trong framework, giữ kết nối để không bắt tay TLS mỗi 3 giây.
extern const uint8_t x509_crt_bundle_start[] asm("_binary_x509_crt_bundle_start");
WiFiClientSecure secureClient;
HTTPClient httpsClient;
const bool SERVER_HTTPS = strncmp(SERVER_URL, "https://", 8) == 0;

unsigned long previousMillis = 0;
const long interval = 3000; // Gửi dữ liệu lên Server mỗi 3 giây
// Tự kết nối lại Wi-Fi: setAutoReconnect của Arduino-ESP32 2.0.x thường bỏ cuộc khi
// điểm phát (hotspot) biến mất hẳn rồi bật lại, nên chủ động gọi lại WiFi.begin() định kỳ.
const unsigned long WIFI_RETRY_MS = 10000;
unsigned long wifiLostMs = 0;       // thời điểm bắt đầu mất Wi-Fi (0 = đang có mạng)
unsigned long lastWifiRetryMs = 0;

float lastTemp = 0.0;
float lastHum  = 0.0;

// Làm nóng: chỉ áp dụng khi chip khởi động do CẤP ĐIỆN (cảm biến MQ nguội).
// Reset bằng nút/USB khi đang chạy thì cảm biến vẫn nóng, không cần chờ.
bool coldBoot = false;

// Mức cảnh báo hiện tại (0 = bình thường, 1 = cảnh báo, 2 = nguy hiểm), có vùng trễ
int gasLevel  = 0;   // MQ-2: rò gas/khói
int co2Level  = 0;   // MQ-135: CO2 tương đương (tối đa mức 1 tại chỗ)
int tempLevel = 0;   // DHT22: nhiệt độ

// Lọc nhiễu ADC: lấy mẫu mỗi 50 ms vào bộ đệm vòng 32 mẫu (khoảng 1,6 s) và dùng TRUNG VỊ.
// Trung vị bỏ được mẫu nhiễu đơn lẻ (15/11/2026: một mẫu MQ-135 nhảy 138 -> 210 mV làm CO2 ước lượng
// vọt lên 3595 ppm); trung bình cộng thì vẫn bị mẫu đó kéo lệch. Các mẫu trải đều theo thời gian
// nên không cùng rơi vào một đợt phát sóng Wi-Fi (nguồn nhiễu ADC thường gặp trên ESP32).
const int ADC_BUF = 32;
const unsigned long ADC_PERIOD_MS = 50;

struct AdcFilter {
  uint16_t raw[ADC_BUF];
  uint16_t mv[ADC_BUF];
  int count = 0;
  int head = 0;

  void add(uint16_t r, uint16_t m) {
    raw[head] = r;
    mv[head] = m;
    head = (head + 1) % ADC_BUF;
    if (count < ADC_BUF) count++;
  }
  static uint16_t median(const uint16_t *src, int n) {
    uint16_t tmp[ADC_BUF];
    memcpy(tmp, src, n * sizeof(uint16_t));
    std::sort(tmp, tmp + n);
    return tmp[n / 2];
  }
  uint16_t medianRaw() const { return count ? median(raw, count) : 0; }
  uint16_t medianMv()  const { return count ? median(mv, count) : 0; }
};

AdcFilter mq2Filter, mq135Filter;
unsigned long lastAdcMs = 0;

// Rs/RL từ điện áp tại chân ADC (mV); NAN nếu không hợp lệ
float rsOverRl(uint32_t adcMv) {
  if (adcMv == 0) return NAN;
  float vout = adcMv * DIVIDER_RATIO;
  if (vout >= VC_MV) return NAN;
  return (VC_MV - vout) / vout;
}

// ppm ước lượng theo đường cong datasheet; NAN nếu chưa hiệu chuẩn hoặc không đo được
float ppmEstimate(uint32_t adcMv, float r0, float a, float b) {
  if (r0 <= 0) return NAN;
  float rs = rsOverRl(adcMv);
  if (isnan(rs)) return NAN;
  return a * powf(rs / r0, b);
}

// Mức có vùng trễ: lên mức ngay khi chạm ngưỡng, chỉ hạ mức khi giảm dưới ngưỡng × (1 − HYSTERESIS).
// Tránh còi bật/tắt liên tục khi giá trị dao động quanh ngưỡng. danger <= 0: không có mức nguy hiểm.
int levelWithHysteresis(float v, float warn, float danger, int prev) {
  if (isnan(v)) return prev;
  if (danger > 0 && (v >= danger || (prev == 2 && v >= danger * (1 - HYSTERESIS)))) return 2;
  if (v >= warn || (prev >= 1 && v >= warn * (1 - HYSTERESIS))) return 1;
  return 0;
}

// Tự kiểm tra phần cứng cảnh báo: gửi ký tự 'T' qua Serial (115200 baud).
// Đèn đỏ 1 s -> còi 3 tiếng ngắn -> đèn xanh 1 s. Chặn vòng lặp khoảng 3 s, chỉ dùng khi kiểm thử.
void selfTest() {
  Serial.println("SELFTEST: bat dau | den DO 1s -> COI 3 tieng -> den XANH 1s");
  digitalWrite(BUZZER_PIN, LOW);
  digitalWrite(LED_GREEN, LOW);
  digitalWrite(LED_RED, HIGH);
  delay(1000);
  digitalWrite(LED_RED, LOW);
  for (int i = 0; i < 3; i++) {
    digitalWrite(BUZZER_PIN, HIGH); delay(250);
    digitalWrite(BUZZER_PIN, LOW);  delay(250);
  }
  digitalWrite(LED_GREEN, HIGH);
  delay(1000);
  Serial.println("SELFTEST: xong");
}

bool connectWiFi() {
  Serial.print("Dang ket noi Wi-Fi");
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  int count = 0;
  while (WiFi.status() != WL_CONNECTED && count < 20) {
    delay(500);
    Serial.print(".");
    count++;
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\n✅ Wi-Fi da ket noi thanh cong!");
    Serial.print("IP ESP32: ");
    Serial.println(WiFi.localIP());
    return true;
  }
  Serial.println("\n⚠️ Khong the ket noi Wi-Fi! Se tu dong thu lai...");
  return false;
}

void setup() {
  Serial.begin(115200);

  // ⚡ Cho USB CDC kết nối ổn định với Windows
  delay(2000);
  unsigned long t0 = millis();
  while (!Serial && millis() - t0 < 3000) {
    delay(10);
  }

  Serial.println("\n==========================================");
  Serial.println("   HỆ THỐNG GIÁM SÁT CHI TIẾT CẢM BIẾN REAL-TIME  ");
  Serial.println("==========================================");

  coldBoot = (esp_reset_reason() == ESP_RST_POWERON);
  Serial.printf("Khoi dong: %s\n", coldBoot ? "cap dien (lam nong MQ 3 phut, tam tat canh bao khi)"
                                            : "reset (cam bien da nong, khong can cho)");
  Serial.printf("Hieu chuan R0: %s\n", (R0_MQ2 > 0 && R0_MQ135 > 0) ? "da co (canh bao theo ppm)"
                                                                     : "CHUA co (canh bao theo RAW)");

  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(LED_RED, OUTPUT);
  pinMode(LED_GREEN, OUTPUT);

  digitalWrite(BUZZER_PIN, LOW);
  digitalWrite(LED_RED, LOW);
  digitalWrite(LED_GREEN, HIGH);

  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);  // ESP32-C3: đo chính xác 0 - 2,5 V (trên mức này bị bão hòa)

  dht.begin();

  WiFi.setAutoReconnect(true);
  connectWiFi();

  if (SERVER_HTTPS) {
    secureClient.setCACertBundle(x509_crt_bundle_start);
    httpsClient.setReuse(true);
    Serial.println("Gui so do qua internet (HTTPS)");
  }
}

void loop() {
  // Lệnh kiểm thử qua Serial: 'T' = tự kiểm tra đèn và còi
  if (Serial.available()) {
    char c = Serial.read();
    if (c == 'T' || c == 't') selfTest();
  }

  // A. Cảnh báo tại chỗ tức thì (Non-blocking - Không bị chặn bởi Wi-Fi hay HTTP)
  if (mq2Filter.count == 0 || millis() - lastAdcMs >= ADC_PERIOD_MS) {
    lastAdcMs = millis();
    // analogReadMilliVolts: điện áp đã hiệu chuẩn theo eFuse của chip
    mq2Filter.add(analogRead(MQ2_PIN), analogReadMilliVolts(MQ2_PIN));
    mq135Filter.add(analogRead(MQ135_PIN), analogReadMilliVolts(MQ135_PIN));
  }
  int mq2_raw   = mq2Filter.medianRaw();
  int mq135_raw = mq135Filter.medianRaw();
  uint32_t mq2_mv   = mq2Filter.medianMv();
  uint32_t mq135_mv = mq135Filter.medianMv();

  bool warmingUp = coldBoot && millis() < WARMUP_MS;

  if (warmingUp) {
    gasLevel = 0;   // cảm biến nguội cho số đo rất cao (đã ghi nhận MQ-2 lên ~3100 lúc cấp điện)
    co2Level = 0;
  } else {
    float gasPpm = ppmEstimate(mq2_mv, R0_MQ2, MQ2_LPG_A, MQ2_LPG_B);
    gasLevel = isnan(gasPpm)
      ? levelWithHysteresis(mq2_raw, GAS_RAW_WARN, GAS_RAW_DANGER, gasLevel)
      : levelWithHysteresis(gasPpm, GAS_PPM_WARN, GAS_PPM_DANGER, gasLevel);

    float co2Ppm = ppmEstimate(mq135_mv, R0_MQ135, MQ135_CO2_A, MQ135_CO2_B);
    co2Level = isnan(co2Ppm)
      ? levelWithHysteresis(mq135_raw, CO2_RAW_WARN, 0, co2Level)
      : levelWithHysteresis(co2Ppm, CO2_PPM_WARN, 0, co2Level);
  }

  // Còi: chỉ cho nguy cơ tức thời (gas/khói, nhiệt độ cháy). Đèn đỏ: có bất kỳ cảnh báo nào.
  bool buzzer = (gasLevel == 2) || (tempLevel == 2);
  bool red    = (gasLevel >= 1) || (co2Level >= 1) || (tempLevel >= 1);
  digitalWrite(BUZZER_PIN, buzzer ? HIGH : LOW);
  digitalWrite(LED_RED, red ? HIGH : LOW);
  // Đèn xanh: sáng khi bình thường, nhấp nháy 1 Hz khi đang làm nóng
  bool green = !red && (!warmingUp || (millis() / 500) % 2 == 0);
  digitalWrite(LED_GREEN, green ? HIGH : LOW);

  // B. Gửi dữ liệu JSON lên Server định kỳ mỗi 3 giây
  unsigned long currentMillis = millis();
  if (currentMillis - previousMillis >= interval) {
    previousMillis = currentMillis;

    float humidity    = dht.readHumidity();
    float temperature = dht.readTemperature();

    if (isnan(humidity) || isnan(temperature)) {
      Serial.println("⚠️ Loi doc DHT22, dung gia tri cu");
      humidity    = lastHum;
      temperature = lastTemp;
    } else {
      lastHum  = humidity;
      lastTemp = temperature;
    }
    tempLevel = levelWithHysteresis(temperature, TEMP_WARN, TEMP_DANGER, tempLevel);

    Serial.printf("🌡️ T=%.1f°C | 💧 H=%.1f%% | 💨 MQ2=%d (%lumV) | 🍃 MQ135=%d (%lumV) | muc gas/co2/nhiet=%d/%d/%d%s\n",
                  temperature, humidity, mq2_raw, (unsigned long)mq2_mv, mq135_raw, (unsigned long)mq135_mv,
                  gasLevel, co2Level, tempLevel, warmingUp ? " | DANG LAM NONG" : "");

    // Nếu mất Wi-Fi thì bỏ qua đợt gửi này; mỗi 10 s chủ động kết nối lại (không chặn loop,
    // đèn/còi cảnh báo tại chỗ vẫn chạy bình thường)
    if (WiFi.status() != WL_CONNECTED) {
      if (wifiLostMs == 0) wifiLostMs = currentMillis;
      if (currentMillis - lastWifiRetryMs >= WIFI_RETRY_MS) {
        lastWifiRetryMs = currentMillis;
        Serial.printf("⚠️ Mat Wi-Fi %lu s, thu ket noi lai...\n", (currentMillis - wifiLostMs) / 1000);
        WiFi.disconnect();
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
      } else {
        Serial.println("⚠️ Mat Wi-Fi, dang cho ket noi lai...");
      }
      return;
    }
    if (wifiLostMs != 0) {
      Serial.printf("✅ Co Wi-Fi lai sau %lu s, IP: %s\n", (currentMillis - wifiLostMs) / 1000,
                    WiFi.localIP().toString().c_str());
      wifiLostMs = 0;
      if (SERVER_HTTPS) secureClient.stop();  // bỏ kết nối HTTPS cũ (đã chết theo Wi-Fi), mở mới
    }

    HTTPClient localHttp;
    HTTPClient &http = SERVER_HTTPS ? httpsClient : localHttp;
    if (SERVER_HTTPS) {
      // Qua 4G + Cloudflare chậm hơn mạng nhà; kết nối được giữ lại cho lần gửi sau
      http.setConnectTimeout(5000);
      http.setTimeout(5000);
      http.begin(secureClient, SERVER_URL);
    } else {
      http.setConnectTimeout(2000);  // Giới hạn thời gian chờ kết nối tối đa 2s
      http.setTimeout(3000);         // Giới hạn thời gian chờ phản hồi tối đa 3s
      http.begin(SERVER_URL);
    }
    http.addHeader("Content-Type", "application/json");
#if defined(CF_ACCESS_CLIENT_ID) && defined(CF_ACCESS_CLIENT_SECRET)
    if (SERVER_HTTPS) {  // Cloudflare Access: cho mạch qua bằng Service Token (không cần email/OTP)
      http.addHeader("CF-Access-Client-Id", CF_ACCESS_CLIENT_ID);
      http.addHeader("CF-Access-Client-Secret", CF_ACCESS_CLIENT_SECRET);
    }
#endif
#ifdef DEVICE_KEY
    if (SERVER_HTTPS) http.addHeader("X-Device-Key", DEVICE_KEY);  // server kiểm tra lần 2
#endif

    String jsonPayload = "{";
    jsonPayload += "\"device_id\":1,";
    jsonPayload += "\"temperature\":" + String(temperature, 1) + ",";
    jsonPayload += "\"humidity\":" + String(humidity, 1) + ",";
    jsonPayload += "\"mq2_value\":" + String(mq2_raw) + ",";
    jsonPayload += "\"mq135_value\":" + String(mq135_raw) + ",";
    jsonPayload += "\"mq2_mv\":" + String(mq2_mv) + ",";
    jsonPayload += "\"mq135_mv\":" + String(mq135_mv) + ",";
    jsonPayload += "\"warming_up\":" + String(warmingUp ? "true" : "false");
    jsonPayload += "}";

    int httpResponseCode = http.POST(jsonPayload);
    if (httpResponseCode > 0) {
      Serial.printf("🚀 Da gui JSON thanh cong | HTTP Code: %d\n", httpResponseCode);
    } else {
      Serial.printf("❌ Loi gui HTTP: %d (%s)\n", httpResponseCode,
                    http.errorToString(httpResponseCode).c_str());
    }
    http.end();
  }
}
