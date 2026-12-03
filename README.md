# Quét Barcode

Trang web tĩnh để quét mã vạch / QR bằng điện thoại, rồi **copy toàn bộ mã** hoặc **xuất Excel**.
Mọi thứ chạy ngay trên trình duyệt, ảnh không được gửi đi đâu.

**Mở trang:** https://triphantotdigi.github.io/website-scan-barcode/

## Hai cách quét

### 1. Quét camera (từng mã, nhanh)
- Bấm **Bật camera để quét**, đưa mã vào khung là tự nhận, không cần bấm chụp.
- Mã mới được thêm ngay, có tiếng bíp và rung. Mã đã có trong danh sách sẽ tự bỏ qua (nháy viền vàng).
- Có nút **Đèn** (đèn flash) và thanh **Zoom** nếu điện thoại hỗ trợ.
- Ô "Nhập tay / máy quét cầm tay" dùng được với máy quét USB/Bluetooth: quét xong là tự thêm.

### 2. Quét từ ảnh (nhiều mã một lần)
- Chụp cả khay tem rồi chọn ảnh (chọn được nhiều ảnh cùng lúc).
- Nhận ảnh JPG, PNG và **HEIC của iPhone** (kể cả ảnh gửi qua AirDrop sang máy tính). Lần đầu mở ảnh HEIC trên Chrome/Edge sẽ tải thêm bộ giải mã khoảng 3 MB.
- Trang sẽ đọc mã vạch. Khi mã quá nhỏ hoặc mờ, trang khôi phục mã Code128 từ hình ảnh và đối chiếu với dãy số in dưới mã.
- Màn hình duyệt kết quả:
  - **Khung xanh**: đã chắc chắn.
  - **Khung vàng**: nên nhìn lại. Bấm vào ảnh nhỏ để xem vị trí trên ảnh gốc, sửa trực tiếp trong ô nếu cần.
  - Bấm **Thêm vào danh sách** để thêm tất cả mã được đánh dấu.

## Mẹo để quét ảnh chính xác
- Chụp thẳng, đủ sáng, không bị loá, các dãy số dưới mã phải đọc được bằng mắt.
- Dùng **ảnh gốc** từ máy. Ảnh gửi qua Zalo/Messenger bị nén nên dễ đọc sai hơn.
- Tem 9 số: vào **Cài đặt**, đặt độ dài từ 9 đến 9 để bỏ qua các mã khác.

## Cài như ứng dụng
Trên điện thoại, mở trang rồi chọn **Thêm vào màn hình chính** (Safari: nút Chia sẻ; Chrome: menu ⋮).

## Kỹ thuật
- HTML/CSS/JS thuần, không cần build. Chạy thử trên máy: `npx serve .` (cần http/https để camera và module hoạt động).
- Đọc mã: [zxing-wasm](https://github.com/Sec-ant/zxing-wasm) (đặt sẵn trong `vendor/`, giấy phép Apache-2.0).
- Đọc ảnh HEIC: [heic-to](https://github.com/hoppergee/heic-to) (libheif, giấy phép LGPL-3.0, đặt trong `vendor/heic-to/`, chỉ tải khi cần).
- Đọc chữ số: [tesseract.js](https://github.com/naptha/tesseract.js), tải từ CDN jsDelivr.
- Khôi phục Code128 mờ: `js/deblur.js`, khớp mô hình vạch kết hợp Viterbi có ràng buộc checksum, chạy trong Web Worker.
- Xuất Excel: `js/xlsx.js` tự tạo file .xlsx, mã được lưu dạng văn bản để giữ số 0 ở đầu.
- Danh sách mã được lưu trong trình duyệt (localStorage), tải lại trang không mất.
