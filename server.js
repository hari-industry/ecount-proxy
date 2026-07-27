// ============================================================================
// 하리산업 이카운트(ECOUNT) API 프록시 서버
// ----------------------------------------------------------------------------
// 역할: 브라우저(거래처/관리자 화면)는 이 서버에만 요청을 보내고,
//       이 서버가 이카운트 인증키(API_CERT_KEY)를 안전하게 보관한 채
//       실제 이카운트 OAPI를 대신 호출합니다.
//
// 왜 필요한가:
//  - 이카운트 API 인증키를 브라우저 JS에 넣으면 페이지 소스로 누구나 훔쳐갈 수 있습니다.
//  - 이카운트 API는 브라우저에서 직접 호출하도록 설계된 게 아니라
//    서버-서버 호출을 전제로 합니다 (CORS 이슈 가능).
//  - 이 서버 하나만 인증키를 갖고, 프론트는 이 서버의 자체 API만 호출합니다.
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
// ============================================================================

require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();
const corsOptions = {
  origin: true, // 요청 보낸 출처를 그대로 허용 (file://로 연 페이지의 'null' origin 포함)
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type'],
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
} = process.env;

if (!ECOUNT_COM_CODE || !ECOUNT_USER_ID || !ECOUNT_API_CERT_KEY) {
  console.warn('[경고] .env에 ECOUNT_COM_CODE / ECOUNT_USER_ID / ECOUNT_API_CERT_KEY 가 설정되지 않았습니다.');
}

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

    // 이카운트 응답 안에서 실패를 나타내는 흔한 패턴들을 최대한 감지합니다.
    // (정확한 성공/실패 필드명은 이카운트 정식 문서로 확인 필요 — 우선은 원본을 그대로 함께 내려줍니다)
    const failCnt = result?.Data?.FailCnt ?? result?.FailCnt;
    const resultRows = result?.Data?.ResultDetails || result?.Data?.Result || result?.ResultDetails;
    const hasRowError = Array.isArray(resultRows) && resultRows.some(r => r?.IsSuccess === false || r?.Errors?.length);
    const statusLooksBad = result?.Status && Number(result.Status) >= 400; // Data가 null이어도 Status만으로 판단
    const hasTopErrors = Array.isArray(result?.Errors) && result.Errors.length > 0;
    const hasErrorObj = result?.Error && Object.keys(result.Error).length > 0;
    const looksFailed = (failCnt && Number(failCnt) > 0) || hasRowError || statusLooksBad || hasTopErrors || hasErrorObj;

    if (looksFailed) {
      // 우선순위: 최상위 Error.Message(인증/권한류 오류) → 행별 ResultDetails[].Errors[].Message(필드 검증류 오류)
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

app.get('/api/health', (req, res) => res.json({ ok: true, mode: USE_TEST ? 'TEST_KEY' : 'API_KEY' }));

app.listen(PORT, () => {
  console.log(`이카운트 프록시 서버 실행 중 (포트 ${PORT}, ${USE_TEST ? 'Test Key' : 'API Key'} 모드)`);
});
