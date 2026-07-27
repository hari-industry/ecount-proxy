// ============================================================================
// 하리산업 이카운트(ECOUNT) API 프록시 서버
// ----------------------------------------------------------------------------
// 역할: 브라우저(거래처/관리자 화면)는 이 서버에만 요청을 보내고,
//       이 서버가 이카운트 인증키(API_CERT_KEY)와 Supabase service_role 키를
//       안전하게 보관한 채 실제 이카운트 OAPI / Supabase DB를 대신 호출합니다.
//
// 왜 필요한가:
//  - 이카운트 API 인증키를 브라우저 JS에 넣으면 페이지 소스로 누구나 훔쳐갈 수 있습니다.
//  - Supabase service_role 키도 마찬가지로 서버에만 있어야 합니다(RLS를 완전히 우회하는 키).
//  - 이 서버 하나만 이 두 인증 정보를 갖고, 프론트는 이 서버의 자체 API만 호출합니다.
//
// !! 반드시 확인해야 할 것 !!
//  이 코드의 거래처 등록(/api/vendors)과 품목 등록(/api/products) 엔드포인트는
//  공개된 이카운트 OAPI 예제에서 명확히 확인되지 않아 "추정 경로"로 작성했습니다.
//  실제 사용 전 반드시 하리산업 이카운트 관리자 화면
//  [Self-Customizing > 정보관리 > API 인증키발급] 페이지에서 제공하는
//  "OAPI 개발 문서"를 열어 정확한 엔드포인트/파라미터명을 확인하고
//  ECOUNT_ENDPOINTS 아래 값을 맞게 고쳐주세요.
//  판매전표 생성(/api/orders/approve, Sale/SaveSale)은 여러 실사용 예제로
//  경로가 확인된 상태라 그대로 써도 됩니다.
//
// !! Supabase staff_profiles 테이블 관련 가정 !!
//  이 코드는 staff_profiles 테이블에 다음 컬럼이 있다고 가정합니다:
//    id (uuid, auth.users.id와 동일), name (text), role (text: 'super_admin' | 그 외)
//  만약 테이블 구조가 다르면 authenticateStaff() 함수의 쿼리 부분만 고치면 됩니다.
// ============================================================================
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();

const corsOptions = {
  origin: true, // 요청 보낸 출처를 그대로 허용 (file://로 연 페이지의 'null' origin 포함)
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'], // Authorization 추가 — 로그인 토큰 헤더 허용
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions)); // 프리플라이트(OPTIONS) 요청을 확실히 처리
app.use(express.json({ limit: '2mb' }));

const {
  ECOUNT_COM_CODE,
  ECOUNT_USER_ID,
  ECOUNT_API_CERT_KEY,
  ECOUNT_USE_TEST_KEY, // 'true' | 'false' — Test Key면 sboapi 도메인, 정식 API Key면 oapi 도메인
  PORT = 4000,
  ALLOWED_ORIGIN, // 프론트가 서빙되는 origin (콤마로 여러 개 가능). 비우면 전체 허용(개발용).
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
} = process.env;

if (!ECOUNT_COM_CODE || !ECOUNT_USER_ID || !ECOUNT_API_CERT_KEY) {
  console.warn('[경고] .env에 ECOUNT_COM_CODE / ECOUNT_USER_ID / ECOUNT_API_CERT_KEY 가 설정되지 않았습니다.');
}
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.warn('[경고] .env에 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 가 설정되지 않았습니다. 로그인/주문 DB 기능이 동작하지 않습니다.');
}

// service_role 키로 생성 — RLS를 완전히 우회하므로 절대 프론트에 노출되면 안 됨
const supabase = (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY)
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { autoRefreshToken: false, persistSession: false } })
  : null;

if (ALLOWED_ORIGIN) {
  const allowed = ALLOWED_ORIGIN.split(',').map(s => s.trim());
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !allowed.includes(origin)) {
      return res.status(403).json({ ok: false, error: '허용되지 않은 origin입니다.' });
    }
    next();
  });
}

const USE_TEST = ECOUNT_USE_TEST_KEY !== 'false'; // 기본값: Test Key 사용
const API_DOMAIN = USE_TEST ? 'sboapi' : 'oapi';

// ============================================================================
// 인증 헬퍼: Authorization: Bearer <supabase access_token> → 직원 정보(name, role)
// ============================================================================
async function authenticateStaff(req) {
  if (!supabase) return { error: 'Supabase가 설정되지 않았습니다.' };
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { error: '로그인 토큰이 없습니다.' };

  const { data: userData, error: userErr } = await supabase.auth.getUser(token);
  if (userErr || !userData?.user) return { error: '토큰이 유효하지 않습니다.' };

  const { data: profile, error: profileErr } = await supabase
    .from('staff_profiles')
    .select('name, role')
    .eq('id', userData.user.id)
    .single();

  if (profileErr || !profile) {
    return { error: '역할 정보를 불러오지 못했습니다. (staff_profiles에 계정이 등록되어 있는지 확인해주세요)' };
  }
  return { staff: { name: profile.name, role: profile.role } };
}

// ============================================================================
// 로그인 후 직원 정보(이름/역할) 조회
// ============================================================================
app.get('/api/auth/me', async (req, res) => {
  const { staff, error } = await authenticateStaff(req);
  if (error) return res.status(401).json({ ok: false, error });
  res.json({ ok: true, staff });
});

// ============================================================================
// 주문 조회 / 생성 / 삭제 / 상태 변경 (Supabase DB)
// ============================================================================

// 조회: vendorCode 쿼리가 있으면 거래처용(비로그인), 없으면 직원용(로그인 필요, 역할별 필터링)
app.get('/api/db/orders', async (req, res) => {
  if (!supabase) return res.status(500).json({ ok: false, error: 'Supabase가 설정되지 않았습니다.' });
  try {
    const { vendorCode } = req.query;
    let query = supabase.from('orders').select('*, order_items(*)').order('created_at', { ascending: false });

    if (vendorCode) {
      // 거래처 화면: 로그인 없이 자기 거래처코드로만 조회
      query = query.eq('vendor_code', vendorCode);
    } else {
      // 직원 화면: 로그인 필요. super_admin이 아니면 본인 담당 주문만
      const { staff, error } = await authenticateStaff(req);
      if (error) return res.status(401).json({ ok: false, error });
      if (staff.role !== 'super_admin') {
        query = query.eq('rep_name', staff.name);
      }
    }

    const { data, error: dbErr } = await query;
    if (dbErr) throw dbErr;
    res.json({ ok: true, orders: data });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 생성: 거래처 화면에서 주문 확정 시 호출 (비로그인)
app.post('/api/db/orders', async (req, res) => {
  if (!supabase) return res.status(500).json({ ok: false, error: 'Supabase가 설정되지 않았습니다.' });
  try {
    const { order } = req.body;
    if (!order?.vendorCode || !order?.items?.length) {
      return res.status(400).json({ ok: false, error: 'order.vendorCode / order.items가 필요합니다.' });
    }
    const { data: orderRow, error: orderErr } = await supabase
      .from('orders')
      .insert({
        vendor_code: order.vendorCode,
        vendor_name: order.vendorName,
        rep_name: order.repName,
        shipping_method: order.shipping,
        shipping_memo: order.shippingMemo || '',
        request_note: order.requestNote || '',
        status: 'pending',
        ecount_status: 'not_sent',
      })
      .select()
      .single();
    if (orderErr) throw orderErr;

    const itemRows = order.items.map(it => ({
      order_id: orderRow.id,
      product_code: it.code,
      product_name: it.name,
      ea_qty: it.eaQty,
      price: it.price,
    }));
    const { error: itemsErr } = await supabase.from('order_items').insert(itemRows);
    if (itemsErr) throw itemsErr;

    res.json({ ok: true, orderId: orderRow.id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 단일 주문 삭제 (거래처 화면 - 비로그인)
app.delete('/api/db/orders/:id', async (req, res) => {
  if (!supabase) return res.status(500).json({ ok: false, error: 'Supabase가 설정되지 않았습니다.' });
  try {
    const { error } = await supabase.from('orders').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 거래처 전체 주문 삭제 (거래처 화면 - 비로그인)
app.delete('/api/db/orders', async (req, res) => {
  if (!supabase) return res.status(500).json({ ok: false, error: 'Supabase가 설정되지 않았습니다.' });
  try {
    const { vendorCode } = req.query;
    if (!vendorCode) return res.status(400).json({ ok: false, error: 'vendorCode가 필요합니다.' });
    const { error } = await supabase.from('orders').delete().eq('vendor_code', vendorCode);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 주문 상태 변경 (승인/반려/반려취소) — 직원 로그인 필요
app.patch('/api/db/orders/:id', async (req, res) => {
  if (!supabase) return res.status(500).json({ ok: false, error: 'Supabase가 설정되지 않았습니다.' });
  const { staff, error } = await authenticateStaff(req);
  if (error) return res.status(401).json({ ok: false, error });
  try {
    const { status } = req.body;
    if (!status) return res.status(400).json({ ok: false, error: 'status가 필요합니다.' });
    const { error: dbErr } = await supabase.from('orders').update({ status }).eq('id', req.params.id);
    if (dbErr) throw dbErr;
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 이카운트 전송 상태 갱신 — 직원 로그인 필요
app.patch('/api/db/orders/:id/ecount-status', async (req, res) => {
  if (!supabase) return res.status(500).json({ ok: false, error: 'Supabase가 설정되지 않았습니다.' });
  const { staff, error } = await authenticateStaff(req);
  if (error) return res.status(401).json({ ok: false, error });
  try {
    const { ecount_status, ecount_slip_nos, ecount_error } = req.body;
    const { error: dbErr } = await supabase
      .from('orders')
      .update({ ecount_status, ecount_slip_nos, ecount_error })
      .eq('id', req.params.id);
    if (dbErr) throw dbErr;
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// --- 세션 캐시 (메모리) -----------------------------------------------------
let session = { ZONE: null, SESSION_ID: null, fetchedAt: 0 };
const SESSION_TTL_MS = 25 * 60 * 1000; // 이카운트 세션은 보통 자동로그아웃 시간이 있어 여유있게 재발급
async function getZone() {
  const res = await fetch(`https://sboapi.ecount.com/OAPI/V2/Zone`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ COM_CODE: ECOUNT_COM_CODE }),
  });
  const data = await res.json();
  const zone = data?.Data?.ZONE || data?.ZONE;
  if (!zone) throw new Error('ZONE 조회 실패: ' + JSON.stringify(data));
  return zone;
}
async function login(zone) {
  const url = `https://${API_DOMAIN}${zone}.ecount.com/OAPI/V2/OAPILogin`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      COM_CODE: ECOUNT_COM_CODE,
      USER_ID: ECOUNT_USER_ID,
      API_CERT_KEY: ECOUNT_API_CERT_KEY,
      LAN_TYPE: 'ko-KR',
      ZONE: zone,
    }),
  });
  const data = await res.json();
  const sessionId = data?.Data?.Datas?.SESSION_ID || data?.Data?.SESSION_ID;
  if (!sessionId) throw new Error('로그인 실패: ' + JSON.stringify(data));
  return sessionId;
}
async function ensureSession() {
  const isFresh = session.SESSION_ID && (Date.now() - session.fetchedAt) < SESSION_TTL_MS;
  if (isFresh) return session;
  const zone = await getZone();
  const sessionId = await login(zone);
  session = { ZONE: zone, SESSION_ID: sessionId, fetchedAt: Date.now() };
  return session;
}
async function ecountPost(path, body) {
  const { ZONE, SESSION_ID } = await ensureSession();
  const url = `https://${API_DOMAIN}${ZONE}.ecount.com${path}?SESSION_ID=${SESSION_ID}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  return data;
}
// --- 엔드포인트 상수 (필요 시 실제 문서 기준으로 수정) ------------------------
const ECOUNT_ENDPOINTS = {
  saveSale: '/OAPI/V2/Sale/SaveSale',               // 판매입력(전표) 저장 — 확인됨
  saveVendor: '/OAPI/V2/Cust/SaveBasicCust',        // 거래처 저장 — 추정, 확인 필요
  saveProduct: '/OAPI/V2/InventoryBasic/SaveBasicProduct', // 품목 저장 — 추정, 확인 필요
  getInventory: '/OAPI/V2/InventoryBalance/GetListInventoryBalanceStatusByLocation', // 재고 조회 — 확인됨
};
// ============================================================================
// 1) 주문 승인 → 판매전표(판매입력) 생성
// ============================================================================
app.post('/api/orders/approve', async (req, res) => {
  try {
    const { order } = req.body;
    if (!order || !order.items?.length) {
      return res.status(400).json({ ok: false, error: 'order.items가 비어있습니다.' });
    }
    const d = new Date(order.time || Date.now());
    const dateStr = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    // 한 주문(order)의 모든 품목은 같은 UPLOAD_SER_NO를 줘서 하나의 전표로 묶습니다.
    const serNo = String(order.id || '0').slice(-4); // 최대 4자리 제한 (SMALLINT(4,0))
    const SaleList = order.items.map((it) => ({
      BulkDatas: {
        UPLOAD_SER_NO: serNo,        // 순번 — 이카운트 필수. 동일 값끼리 한 전표로 묶임
        IO_DATE: dateStr,            // 일자 YYYYMMDD
        CUST: order.vendorCode,      // 거래처코드
        CUST_DES: order.vendorName,  // 거래처명
        EMP_CD: order.repCode || order.rep || '', // 담당자(코드)
        WH_CD: process.env.ECOUNT_WH_CD || '10',  // 출하창고 — 이카운트 필수. .env의 ECOUNT_WH_CD로 실제 창고코드 지정 필요
        IO_TYPE: '11',                // 거래유형 11 (하리산업 Self-Customizing 설정 기준)
        PROD_CD: it.code,             // 품목코드 — 이카운트 필수
        PROD_DES: it.name,
        QTY: it.eaQty,                // 수량 — 이카운트 필수. 최종 EA 수량 (BOX→EA 환산 완료된 값)
        PRICE: it.price,
        SUPPLY_AMT: it.eaQty * it.price,
        VAT_AMT: Math.round(it.eaQty * it.price * 0.1),
        REMARKS: order.requestNote || '',       // 적요 = 요청사항
        U_MEMO2: order.shippingMemo || '',      // 메모(화면 라벨) = 문자형식2 = 배송 지점
        U_MEMO3: (order.repCode || order.rep || ''), // 거래처관리담당자(화면 라벨) = 문자형식3 = 담당자코드, 이카운트 필수 항목으로 확인됨
        PJT_CD: order.projectCode || '',        // 프로젝트코드 (배송방법별)
      },
    }));
    const result = await ecountPost(ECOUNT_ENDPOINTS.saveSale, { SaleList });
    console.log('[SaveSale 원본 응답]', JSON.stringify(result));
    const failCnt = result?.Data?.FailCnt ?? result?.FailCnt;
    const resultRows = result?.Data?.ResultDetails || result?.Data?.Result || result?.ResultDetails;
    const hasRowError = Array.isArray(resultRows) && resultRows.some(r => r?.IsSuccess === false || r?.Errors?.length);
    const statusLooksBad = result?.Status && Number(result.Status) >= 400;
    const hasTopErrors = Array.isArray(result?.Errors) && result.Errors.length > 0;
    const hasErrorObj = result?.Error && Object.keys(result.Error).length > 0;
    const looksFailed = (failCnt && Number(failCnt) > 0) || hasRowError || statusLooksBad || hasTopErrors || hasErrorObj;
    if (looksFailed) {
      const rowErrorMsgs = Array.isArray(resultRows)
        ? resultRows.flatMap(r => (r?.Errors || []).map(e => `${e.ColCd || ''}: ${e.Message || ''}`)).filter(Boolean)
        : [];
      const detailMsg = result?.Error?.Message
        || (rowErrorMsgs.length ? rowErrorMsgs.join(' / ') : '')
        || result?.Errors?.[0]?.Message || result?.Errors?.[0]?.message
        || (typeof result?.Error === 'string' ? result.Error : '')
        || '이카운트가 오류를 반환했습니다. ecountResult를 확인해주세요.';
      return res.status(200).json({ ok: false, error: detailMsg, ecountResult: result });
    }
    const slipNos = result?.Data?.SlipNos;
    res.json({ ok: true, slipNos, ecountResult: result });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});
// ============================================================================
// 2) 거래처 등록 → 이카운트 거래처코드 동기화
//    !! saveVendor 엔드포인트/필드명은 실제 문서로 검증 필요 (위 안내 참고) !!
// ============================================================================
app.post('/api/vendors', async (req, res) => {
  try {
    const { vendor } = req.body;
    if (!vendor?.code || !vendor?.name) {
      return res.status(400).json({ ok: false, error: 'vendor.code / vendor.name이 필요합니다.' });
    }
    const CustList = [{
      Line: '0',
      BulkDatas: {
        CUST: vendor.code,
        CUST_DES: vendor.name,
        EMP_CD: vendor.repCode || '',
      },
    }];
    const result = await ecountPost(ECOUNT_ENDPOINTS.saveVendor, { CustList });
    res.json({ ok: true, ecountResult: result });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});
// ============================================================================
// 3) 품목 등록/단가 변경 → 이카운트 품목코드 동기화
//    !! saveProduct 엔드포인트/필드명은 실제 문서로 검증 필요 (위 안내 참고) !!
// ============================================================================
app.post('/api/products', async (req, res) => {
  try {
    const { product } = req.body;
    if (!product?.code || !product?.name) {
      return res.status(400).json({ ok: false, error: 'product.code / product.name이 필요합니다.' });
    }
    const ProdList = [{
      Line: '0',
      BulkDatas: {
        PROD_CD: product.code,
        PROD_DES: product.name,
        OUT_PRICE: product.price,
        BOX_QTY: product.box,
      },
    }];
    const result = await ecountPost(ECOUNT_ENDPOINTS.saveProduct, { ProdList });
    res.json({ ok: true, ecountResult: result });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});
// ============================================================================
// 4) 재고 조회 (선택 — 주문화면 재고부족 표시 등에 활용 가능)
// ============================================================================
app.post('/api/inventory', async (req, res) => {
  try {
    const today = new Date();
    const baseDate = today.getFullYear() + String(today.getMonth() + 1).padStart(2, '0') + String(today.getDate()).padStart(2, '0');
    const result = await ecountPost(ECOUNT_ENDPOINTS.getInventory, {
      BASE_DATE: baseDate,
      COM_CODE: ECOUNT_COM_CODE,
      USER_ID: ECOUNT_USER_ID,
      API_CERT_KEY: ECOUNT_API_CERT_KEY,
      LAN_TYPE: 'ko-KR',
    });
    res.json({ ok: true, ecountResult: result });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/health', (req, res) => res.json({ ok: true, mode: USE_TEST ? 'TEST_KEY' : 'API_KEY', supabase: !!supabase }));

app.listen(PORT, () => {
  console.log(`이카운트 프록시 서버 실행 중 (포트 ${PORT}, ${USE_TEST ? 'Test Key' : 'API Key'} 모드, Supabase ${supabase ? '연결됨' : '미설정'})`);
});
