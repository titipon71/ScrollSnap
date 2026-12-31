# Preview Behavior Baseline

เอกสารนี้ล็อกพฤติกรรมของหน้า Preview ก่อนเริ่มปรับโครงสร้าง UI/UX ตาม `PREVIEW_UI_UX_PLAN.md` เพื่อให้การแก้ markup ใน Phase ถัดไปไม่ทำให้ flow, event binding หรือ keyboard shortcut เดิมเสียหาย

บันทึก baseline: 2027-01-01

## 1. Flow และสถานะหลัก

### Loading

- หน้าเริ่มด้วยหัวข้อ `กำลังประมวลผลภาพ...` และคำอธิบายว่ากำลังต่อเฟรม
- ปุ่มดู แก้ และส่งออกทั้งหมดถูก `disabled` จนกว่าจะต่อภาพสำเร็จ
- อ่าน capture จาก query string `?capture=<id>` แล้วโหลด key `capture:<id>` จาก `chrome.storage.local`
- หลังประมวลผลต้องลบ capture key นั้นเสมอ ทั้งกรณีสำเร็จและเกิดข้อผิดพลาด

### Ready

- ต่อเฟรมทั้งหมดลง `#resultCanvas` และเก็บ canvas ต้นฉบับสำหรับ crop, draw, undo และ redo
- แสดงชื่อหน้า ขนาดภาพ จำนวนเฟรม คำเตือนการแคปไม่ครบ ช่องว่างระหว่างเฟรม และการลดความละเอียด
- เปิดใช้งาน Zoom, Draw, Crop, Copy, PDF mode, PDF, JPG และ PNG เมื่อ canvas มีภาพและมีอย่างน้อยหนึ่งเฟรม
- ค่าเริ่มต้นเป็นโหมด fit width; คลิก canvas หรือปุ่ม Zoom เพื่อสลับกับขนาดจริง 100%
- ข้อความสถานะแสดงใน `#statusBanner` และข้อความใหม่ต้องไม่ถูก timer ของข้อความเก่าซ่อนก่อนเวลา

### Crop

- เปิด Crop แล้วแสดง overlay และกรอบเริ่มต้นภายในส่วนของภาพที่มองเห็น
- ลากกรอบเดิม, resize ได้ 8 ทิศทาง หรือคลิก-ลากพื้นที่ว่างเพื่อสร้างกรอบใหม่
- ลากใกล้ขอบ viewport แล้วเลื่อนหน้าอัตโนมัติ; ที่ขนาดจริงสามารถเลื่อนแนวนอนใน canvas wrapper ได้
- `Enter` หรือปุ่ม Apply ยืนยัน; `Escape` หรือปุ่ม Cancel ยกเลิก
- พื้นที่ต่ำกว่า 20 × 20 px ต้องไม่ถูกนำไป crop
- Crop เป็นส่วนหนึ่งของ undo/redo และ crop ซ้ำต้องอ้างพิกัดจากผล crop ปัจจุบัน
- หลัง crop แสดงปุ่มคืนภาพเต็ม; การคืนภาพเต็มต้องรักษาสิ่งที่วาดไว้
- ระหว่างสร้าง PDF ห้าม crop, reset, draw, undo หรือ redo และต้องแจ้งให้รอ

### Drawing

- เปิด Draw แล้วแสดง `#drawLayer` และ `#drawToolbar` โดยไม่ขยับภาพ
- เครื่องมือเดิม: Select, Arrow, Rectangle, Text, Highlight และ Blur
- รองรับเลือก ย้าย resize เปลี่ยนสี/ขนาด ลบ และดับเบิลคลิกข้อความเพื่อแก้ไข
- ชิ้นงานระหว่างลากอยู่บน draft canvas; canvas ผลลัพธ์เปลี่ยนเมื่อจบ interaction
- การกดปุ่มบน topbar ต้อง commit ข้อความที่กำลังพิมพ์ก่อนส่งออกหรือเปลี่ยนโหมด
- เปิด Crop ขณะ Draw อยู่ต้องปิด Draw; เปิด Draw ขณะ Crop อยู่ต้องปิด Crop
- Draw และ Crop ใช้ undo/redo stack เดียวกันตามลำดับการแก้ไขจริง
- ถ้ามีสิ่งที่วาดซึ่งยังไม่บันทึกหรือคัดลอก การปิดหรือ refresh ต้องเรียก browser unload confirmation

### Exporting

- PNG และ Clipboard ใช้ `image/png`; JPG ใช้ `image/jpeg` quality 0.92
- PDF รองรับหน้าเดียวยาวและ A4; หน้าเดียวยาวต้องแบ่งอัตโนมัติเมื่อเกิน 14,000 pt
- ระหว่างสร้าง PDF ปุ่ม PDF ถูกปิดและเปลี่ยนข้อความเป็นสถานะกำลังสร้าง
- เมื่อส่งออกสำเร็จ สถานะเอกสารปัจจุบันถือว่าถูกบันทึกแล้ว
- ถ้า `canvas.toBlob()` คืน `null` ต้องแสดง error พร้อมแนะนำให้ crop ภาพให้เล็กลง
- Clipboard และ PDF errors ต้องแสดงผ่าน status banner ไม่ปล่อย error เงียบ

### Error

- ถ้าไม่มี capture ตาม URL ให้แสดง `ไม่พบภาพที่แคปไว้ล่าสุด` และปุ่มทั้งหมดยังคง disabled
- ถ้า capture ไม่มี frame ให้แสดง `ไม่พบข้อมูลภาพที่แคป`
- ถ้าต่อภาพล้มเหลว ให้แสดง `เกิดข้อผิดพลาดในการรวมภาพ` พร้อมรายละเอียด และปุ่มทั้งหมดยังคง disabled
- Capture key ต้องถูกลบแม้การต่อภาพล้มเหลว
- คำเตือนหลายรายการต้องรวมอยู่ใน status message เดียว ไม่เขียนทับกัน

## 2. Interaction ที่ต้องไม่เปลี่ยน

| พื้นที่ | Trigger | พฤติกรรม baseline |
|---|---|---|
| Zoom | คลิก `#zoomToggleBtn` หรือ `#resultCanvas` | สลับ `fit-width` / `actual-size` และเปลี่ยน label |
| Draw | คลิก `#drawToggleBtn` | เปิด/ปิด draw layer และ toolbar |
| Crop | คลิก `#cropToggleBtn` | เปิด/ปิด crop overlay |
| Restore | คลิก `#resetCropBtn` | คืน full view โดยคง shapes |
| Crop overlay | mouse down/move/up | create, move หรือ resize crop rect |
| Draw layer | pointer down/move/up | วาด เลือก ย้าย หรือ resize shape |
| Text | คลิกด้วย Text tool | เปิด textarea; คลิกภายนอกหรือยืนยันเพื่อ commit |
| Text | ดับเบิลคลิกข้อความ | เปิดแก้ข้อความเดิม |
| Export | คลิก Copy/PNG/JPG/PDF | ส่งออก canvas ที่เห็นอยู่ รวม crop และ drawing |
| Close/refresh | `beforeunload` | เตือนเมื่อ drawing ยังไม่ถูกส่งออก |

## 3. Keyboard shortcuts

### Crop (`preview.js`)

| เงื่อนไข | Key | ผลลัพธ์ |
|---|---|---|
| Crop active | `Enter` | ยืนยัน crop |
| Crop active | `Escape` | ออกจาก Crop โดยไม่ใช้กรอบ |

### Draw (`draw.js`)

Shortcut ของเครื่องมืออ้าง `KeyboardEvent.code` เพื่อให้ทำงานได้เมื่อ keyboard layout เป็นภาษาไทย

| เงื่อนไข | Key | ผลลัพธ์ |
|---|---|---|
| Draw active | `V` | Select |
| Draw active | `A` | Arrow |
| Draw active | `R` | Rectangle |
| Draw active | `T` | Text |
| Draw active | `H` | Highlight |
| Draw active | `B` | Blur |
| Draw active | `Escape` | ยกเลิก drag; ถ้ามี selection ให้ deselect; ไม่เช่นนั้นปิด Draw |
| Draw active | `Delete` / `Backspace` | ลบ shape ที่เลือก |
| ไม่มี text editor/crop | `Ctrl/Cmd + Z` | Undo |
| ไม่มี text editor/crop | `Ctrl/Cmd + Y` | Redo |
| ไม่มี text editor/crop | `Ctrl/Cmd + Shift + Z` | Redo |
| Text editor active | `Ctrl/Cmd + Enter` | Commit ข้อความ |
| Text editor active | `Escape` | Commit/ปิด editor โดยไม่ปิด Draw |

ข้อจำกัดเดิม:

- ระหว่าง drag รับเฉพาะ `Escape` เพื่อยกเลิก drag
- ไม่ใช้ tool shortcuts เมื่อกด `Alt` หรือ focus อยู่ที่ `<select>`
- Crop shortcuts มีลำดับเหนือ Draw shortcuts เพราะ Draw handler ไม่ทำงานเมื่อ Crop active

## 4. DOM contract ที่ JavaScript อ้างถึง

ห้าม rename หรือลบรายการเหล่านี้โดยไม่แก้ call site ใน `preview/preview.js`, `preview/draw.js` และ regression tests พร้อมกัน

### IDs

| กลุ่ม | IDs |
|---|---|
| Metadata/status | `pageTitle`, `imageMeta`, `statusBanner` |
| Canvas/view | `resultCanvas`, `canvasWrapper` |
| Topbar controls | `zoomToggleBtn`, `drawToggleBtn`, `cropToggleBtn`, `resetCropBtn`, `copyBtn`, `pdfModeSelect`, `downloadPdfBtn`, `downloadJpgBtn`, `downloadPngBtn` |
| Crop | `cropOverlay`, `cropBox`, `cropSizeBadge`, `cropFloatingBar`, `applyCropBtn`, `cancelCropBtn` |
| Draw layers | `drawLayer`, `draftCanvas`, `selectionBox`, `drawToolbar` |
| Draw actions | `undoBtn`, `redoBtn`, `deleteShapeBtn`, `drawDoneBtn` |

### Classes/selectors and data attributes

| Selector | ผู้ใช้ | หน้าที่ |
|---|---|---|
| `.topbar` | `draw.js` | commit text และประสาน Draw/Crop ก่อนคำสั่ง topbar |
| `.arrow-end` | `draw.js` | จุดจับหัว/ท้ายลูกศร |
| `.crop-handle` | `preview.js` | จุดจับ resize crop |
| `[data-tool]` | `draw.js` | เลือกเครื่องมือ |
| `[data-color]` | `draw.js` | เลือกสี |
| `[data-size]` | `draw.js` | เลือกขนาด |
| `data-handle` | `draw.js` | ทิศ/ปลายสำหรับ resize shape |
| `data-dir` | `preview.js` | ทิศสำหรับ resize crop |
| `.hidden` | ทั้งสองไฟล์ | ซ่อน overlay, toolbar, draft และ status |
| `.active-tool` | ทั้งสองไฟล์ | แสดงสถานะ Draw/Crop ที่ active |
| `.fit-width`, `.actual-size` | `preview.js` | โหมด zoom |

`tests/preview-dom-contract.test.js` ตรวจ selector แบบ literal ที่ JavaScript อ้างถึงกับ `preview.html` และตรวจ ID ซ้ำ เพื่อป้องกัน markup refactor ทำให้ binding ขาดโดยไม่รู้ตัว

## 5. Baseline validation

รันก่อนแก้ markup ใน Phase 1:

```text
node --check preview/preview.js
node --check preview/draw.js
node --check preview/shapes.js
node --test
```

ผลวันที่ 2027-01-01 ก่อนเพิ่ม Phase 0 artifacts:

- Syntax checks: ผ่านทั้งหมด
- Unit tests: 191 passed, 0 failed, 0 skipped
- Duration: ประมาณ 6.6 วินาที
- Browser E2E และ manual matrix: ไม่ได้รันใน Phase 0 รอบนี้; ผล browser run ล่าสุดที่บันทึกไว้ยังอยู่ใน `docs/manual-test-matrix.md`

## 6. Gate สำหรับ Phase ถัดไป

ก่อน merge การเปลี่ยน markup ของหน้า Preview:

1. รัน `node --test tests/preview-dom-contract.test.js`
2. รัน `node --test`
3. ตรวจ flow Ready, Crop, Draw, Export และ Error ตาม checklist นี้
4. ถ้าต้องเปลี่ยน selector ให้อัปเดต JavaScript, contract test และเอกสารนี้ใน change เดียวกัน
