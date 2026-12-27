-- 仅在首次初始化数据库时创建连镜专用非超级用户，授权范围限定在独立的业务数据库。
\getenv password LIANJING_DB_PASSWORD
CREATE ROLE nfc_lianjing LOGIN PASSWORD :'password';
CREATE DATABASE nfc_lianjing OWNER nfc_lianjing;
