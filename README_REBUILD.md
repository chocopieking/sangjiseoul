# 상지서울 통합경영관리시스템 (SJS ERP 2.0) — 개발 이관 및 재구축 패키지

- 생성일: 2026-12-07

## 포함된 폴더 구성
- `handoff-docs/` : 시스템 아키텍처, API/AI 명세, PostgreSQL DB DDL 스키마, 설치·이관 가이드, 재구축 프롬프트 (5종)
- `src/` : React 19 + TypeScript 프론트엔드 전체 소스코드 (Views 21종, Components 45종, Utils 24종 등)
- `server/` 및 `server.ts` : Express 백엔드 + Gemini AI 프록시 + Kordoc 한글(HWP/HWPX) 처리 서비스
- 루트 설정 파일 : `package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`, `.env.example`, `metadata.json`

## 빠른 실행
1. `npm install`
2. `.env.example`을 `.env`로 복사 후 `GEMINI_API_KEY` 설정
3. `npm run dev` (개발) 또는 `npm run build && npm start` (운영)

> 보안 안내: 실제 `.env` 비밀키와 `node_modules`는 패키지에서 안전하게 제외되어 있습니다.