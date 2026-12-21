"""Python 3 + g++: kiểm tra hàm thật trong main.cpp, không nạp mạch."""
from pathlib import Path
import tempfile,subprocess
root=Path(__file__).resolve().parents[1]/'IoT/IoTAirQuality'
s=(root/'src/main.cpp').read_text(encoding='utf8')
source = '''
#include <bits/stdc++.h>
#include "calibration.h"
using namespace std;
''' + s[s.index('const int ADC_BUF'):s.index('void selfTest()')] + '''
int main(){
  AdcFilter f;
  for(int i=0;i<32;i++)f.add(100,100);
  for(int i=0;i<15;i++)f.add(900,900);
  assert(f.medianMv()==100);
  f.add(900,900);
  assert(f.medianMv()==900);
  assert(isnan(rsOverRl(0)));
  assert(abs(rsOverRl(1000)-7.0/3)<0.001);
  int p=0,i=0;
  int expected[]={0,1,1,1,0,2,2,1,1,0};
  for(int v:{899,900,846,810,809,1800,1620,1619,810,809}){
    p=levelWithHysteresis(v,GAS_PPM_WARN,GAS_PPM_DANGER,p);
    assert(p==expected[i++]);
  }
  assert(levelWithHysteresis(NAN,TEMP_WARN,TEMP_DANGER,2)==2);
  cout<<"PASS: median, Rs/RL, LPG hysteresis, missing DHT"<<endl;
}
'''
with tempfile.TemporaryDirectory() as tmp:
    exe=Path(tmp)/'check.exe'
    subprocess.run(['g++','-std=c++11','-I',str(root/'include'),'-x','c++','-','-o',str(exe)],input=source.encode(),check=True)
    subprocess.run([str(exe)],check=True)
