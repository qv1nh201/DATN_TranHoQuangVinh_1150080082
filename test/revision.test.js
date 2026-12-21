const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {validateReading} = require('../validate');
const {createDetector} = require('../anomaly');
const {THRESHOLDS,levelWithHysteresis} = require('../thresholds');
const sample = {device_id:1,temperature:30,humidity:50,mq2_value:120,mq135_value:100,mq2_mv:100,mq135_mv:120};
test('DHT22 không đọc được: chấp nhận hai null, từ chối lỗi một trường hoặc thiếu MQ',()=>{
  const r={...sample,temperature:null,humidity:null};
  assert.deepEqual(validateReading(r).errors,[]);
  assert.ok(validateReading({...r,humidity:10}).errors.length);
  assert.ok(validateReading({...r,mq2_value:null}).errors.length);
});
test('Mất MQ-2 vẫn xét CO2, mất MQ-135 giữ mức cũ',()=>{
  const d=createDetector();
  assert.equal(d.evaluate(1,{...sample,mq2_mv:0},1500).suppressCo2,false);
  assert.equal(d.evaluate(1,{...sample,mq135_mv:0},null).suppressCo2,true);
});
test('CO2 ngoài phạm vi vẫn được chuyển đến bước xét cảnh báo',()=>{
  const r=createDetector().evaluate(1,sample,41000);
  assert.equal(r.anomaly,'out_of_range');
  assert.equal(r.suppressCo2,false);
});
test('Hysteresis trên hai biên 810 và 1620',()=>{
  let p=0;
  const levels=[899,900,846,810,809,1800,1620,1619,810,809].map(v=>p=levelWithHysteresis(v,THRESHOLDS.mq2_value,p));
  assert.deepEqual(levels,[0,1,1,1,0,2,2,1,1,0]);
});
test('Dashboard ưu tiên trạng thái server và vẫn tính mức cho demo',()=>{
  const html=fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
  const get=fn=>html.match(new RegExp('function '+fn+'\\([^]*?\\n}'))[0];
  const levels=Function('ORDER','METRICS','isNum',get('levelOf')+'\n'+get('levelsOf')+'\nreturn levelsOf;')(
    ['gas'],{gas:{gas:true,get:r=>r.lpg_ppm,th:()=>THRESHOLDS.mq2_value}},Number.isFinite);
  assert.equal(levels({lpg_ppm:846,levels:{mq2_value:1}}).gas,1);
  assert.equal(levels({lpg_ppm:846}).gas,0);
  assert.equal(levels({warming_up:true,lpg_ppm:2000}).gas,0);
});
test('API thật trên localhost, SQL và Telegram giả lập: giữ mức nhiệt khi DHT mất, chỉ cập nhật sau commit',async t=>{
  delete process.env.APP_PASSWORD;
  const db=require('../db/db');
  const telegram=require('../telegram');
  t.mock.method(telegram,'sendTelegram',async()=>true);
  let last,fail=false,id=0;
  t.mock.method(db,'query',async sql=>sql.includes('TOP 1 r.*')?[last]:[{name:'test',location:'lab'}]);
  t.mock.method(db,'transaction',async f=>{
    if(fail) throw Error('mock rollback');
    return f(async (q,p)=>{
      if(q.includes('INSERT INTO dbo.sensor_readings')) {
        last={...sample,id:++id,temperature:p.temperature[1],humidity:p.humidity[1]};
        return [{id}];
      }
      return [];
    });
  });
  const app=require('../server');
  const srv=app.listen(0,'127.0.0.1');
  t.after(()=>srv.close());
  await require('node:events').once(srv,'listening');
  const url='http://127.0.0.1:'+srv.address().port+'/api/';
  const post=r=>fetch(url+'sensor-data',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...sample,...r})});
  const read=async()=> (await fetch(url+'latest-data')).json();
  for(const [temperature,level] of [[55,2],[50,2],[null,2],[45,1],[38,1],[35,0]]) {
    assert.equal((await post({temperature,humidity:temperature===null?null:50})).status,201);
    assert.equal((await read()).levels.temperature,level);
  }
  fail=true;
  assert.equal((await post({temperature:56})).status,500);
  assert.equal((await read()).levels.temperature,0);
  for(const [method,route] of [['POST','ai/train'],['POST','alerts/ack-all'],['PUT','settings/thresholds'],['PUT','settings/telegram']]) {
    const result=await fetch(url+route,{method,headers:{'cf-ray':'mock'}});
    assert.equal(result.status,403);
  }
});
