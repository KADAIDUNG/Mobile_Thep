// ============================================================
// CẤU HÌNH APP MOBILE NHẬP & KIỂM KÊ BÃI THÉP (ĐỘC LẬP 100%)
// ============================================================
window.APP_CONFIG = {
    CORRECT_PASSWORD: "777",
    DEFAULT_API_URL: "https://script.google.com/macros/s/AKfycbw47eHCPJdlsGhkRhiAD9Ai6rYVSh1NtiRtvokd7hbkTc0Rt96np2Pp4aAMYQfhg765JA/exec",
    CACHE_DB_NAME: "DDCYardMobileEntryDB",
    CACHE_STORE_NAME: "yardCache",
    CACHE_KEY: "latestYardDataset"
};

function getApiUrl() {
    return localStorage.getItem('DDC_YARD_MOBILE_API_URL') || window.APP_CONFIG.DEFAULT_API_URL;
}
