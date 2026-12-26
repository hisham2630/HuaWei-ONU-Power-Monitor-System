const Database = require('better-sqlite3');
const CryptoJS = require('crypto-js');
const bcrypt = require('bcryptjs');
const path = require('path');

/**
 * Database Module
 * Handles all database operations with encryption for sensitive data
 */

class DatabaseManager {
  constructor(dbPath = './data/onu_monitor.db', encryptionKey = process.env.ENCRYPTION_KEY || 'default-key-change-me') {
    this.dbPath = dbPath;
    this.encryptionKey = encryptionKey;
    this.db = null;
    this.init();
  }

  /**
   * Initialize database and create tables
   */
  init() {
    const dbDir = path.dirname(this.dbPath);
    const fs = require('fs');

    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    this.db = new Database(this.dbPath);

    // Create users table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_login DATETIME
      )
    `);

    // Create ONU devices table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS onu_devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        username TEXT NOT NULL,
        password_encrypted TEXT NOT NULL,
        onu_type TEXT NOT NULL CHECK(onu_type IN ('blue', 'red', 'tenda')),
        enabled INTEGER DEFAULT 1,
        
        -- Monitoring settings
        monitoring_interval INTEGER DEFAULT 900,
        retry_attempts INTEGER DEFAULT 3,
        retry_delay INTEGER DEFAULT 3,
        
        -- Notification settings
        notify_rx_power INTEGER DEFAULT 0,
        rx_power_threshold REAL DEFAULT -27.0,
        notify_temp_high INTEGER DEFAULT 0,
        temp_high_threshold REAL DEFAULT 70.0,
        notify_temp_low INTEGER DEFAULT 0,
        temp_low_threshold REAL DEFAULT 0.0,
        notify_offline INTEGER DEFAULT 0,
        
        -- Notification state tracking
        last_notification_sent DATETIME,
        is_offline_notified INTEGER DEFAULT 0,
        consecutive_failures INTEGER DEFAULT 0,
        
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Create SMS API configuration table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sms_config (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        api_url TEXT NOT NULL,
        phone_numbers TEXT,
        enabled INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS telegram_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        bot_token_encrypted TEXT,
        chat_ids TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0
      )
    `);

    // Create device groups table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Create monitoring cache table for storing latest device data
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS monitoring_cache (
        device_id INTEGER PRIMARY KEY,
        status TEXT NOT NULL,
        data TEXT,
        last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (device_id) REFERENCES onu_devices(id) ON DELETE CASCADE
      )
    `);

    // Per-device reboot schedules (Huawei Blue/Red UI ONU)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_reboot_schedules (
        device_id INTEGER PRIMARY KEY,
        enabled INTEGER DEFAULT 1,
        days_mask INTEGER NOT NULL DEFAULT 0,
        time_local TEXT NOT NULL,
        notify_on_failure INTEGER DEFAULT 1,
        last_run_at DATETIME,
        last_run_status TEXT,
        last_run_message TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (device_id) REFERENCES onu_devices(id) ON DELETE CASCADE
      )
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS device_reboot_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id INTEGER NOT NULL,
        scheduled_for TEXT,
        started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        status TEXT NOT NULL,
        message TEXT,
        FOREIGN KEY (device_id) REFERENCES onu_devices(id) ON DELETE CASCADE
      )
    `);

    // Migrate existing tables if needed
    this.migrateDatabase();

    // Create default admin user if not exists
    this.createDefaultAdmin();
  }

  /**
   * Migrate database schema for new columns
   */
  migrateDatabase() {
    const columns = [
      'monitoring_interval INTEGER DEFAULT 900',
      'retry_attempts INTEGER DEFAULT 3',
      'retry_delay INTEGER DEFAULT 3',
      'notify_rx_power INTEGER DEFAULT 0',
      'rx_power_threshold REAL DEFAULT -27.0',
      'notify_temp_high INTEGER DEFAULT 0',
      'temp_high_threshold REAL DEFAULT 70.0',
      'notify_temp_low INTEGER DEFAULT 0',
      'temp_low_threshold REAL DEFAULT 0.0',
      'notify_offline INTEGER DEFAULT 0',
      'last_notification_sent DATETIME',
      'is_offline_notified INTEGER DEFAULT 0',
      'consecutive_failures INTEGER DEFAULT 0',
      'group_id INTEGER',
      // Display preferences
      'show_temperature INTEGER DEFAULT 0',
      'show_ui_type INTEGER DEFAULT 0',
      'show_tx_power INTEGER DEFAULT 0',
      'show_port_speeds INTEGER DEFAULT 0',
      'show_online_duration INTEGER DEFAULT 0',
      'port_selections TEXT',
      // Ethernet port monitoring preferences
      'port_monitoring_config TEXT',
      'notify_port_down INTEGER DEFAULT 0'
    ];

    for (const column of columns) {
      const columnName = column.split(' ')[0];
      try {
        this.db.exec(`ALTER TABLE onu_devices ADD COLUMN ${column}`);
      } catch (err) {
        // Column already exists, ignore
      }
    }

    // Add phone_numbers column to sms_config if it doesn't exist
    try {
      this.db.exec(`ALTER TABLE sms_config ADD COLUMN phone_numbers TEXT`);
    } catch (err) {
      // Column already exists, ignore
    }

    // Per-day reboot times (use_per_day + day_times JSON)
    try {
      this.db.exec(`ALTER TABLE device_reboot_schedules ADD COLUMN use_per_day INTEGER DEFAULT 0`);
    } catch (err) {
      // Column already exists, ignore
    }
    try {
      this.db.exec(`ALTER TABLE device_reboot_schedules ADD COLUMN day_times TEXT`);
    } catch (err) {
      // Column already exists, ignore
    }
  }

  /**
   * Create default admin user
   */
  createDefaultAdmin() {
    const stmt = this.db.prepare('SELECT COUNT(*) as count FROM users');
    const result = stmt.get();

    if (result.count === 0) {
      const defaultPassword = 'admin123';
      const passwordHash = bcrypt.hashSync(defaultPassword, 10);

      const insert = this.db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)');
      insert.run('admin', passwordHash);

      console.log('Default admin user created: admin / admin123');
      console.log('IMPORTANT: Please change the default password!');
    }
  }

  /**
   * Encrypt sensitive data
   */
  encrypt(data) {
    return CryptoJS.AES.encrypt(data, this.encryptionKey).toString();
  }

  /**
   * Decrypt sensitive data
   */
  decrypt(encryptedData) {
    const bytes = CryptoJS.AES.decrypt(encryptedData, this.encryptionKey);
    return bytes.toString(CryptoJS.enc.Utf8);
  }

  /**
   * User Authentication
   */
  authenticateUser(username, password) {
    const stmt = this.db.prepare('SELECT * FROM users WHERE username = ?');
    const user = stmt.get(username);

    if (!user) {
      return null;
    }

    const isValid = bcrypt.compareSync(password, user.password_hash);

    if (isValid) {
      // Update last login
      const updateStmt = this.db.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?');
      updateStmt.run(user.id);

      return {
        id: user.id,
        username: user.username
      };
    }

    return null;
  }

  /**
   * Change user password
   */
  changePassword(username, newPassword) {
    const passwordHash = bcrypt.hashSync(newPassword, 10);
    const stmt = this.db.prepare('UPDATE users SET password_hash = ? WHERE username = ?');
    const result = stmt.run(passwordHash, username);
    return result.changes > 0;
  }

  /**
   * Add ONU device
   */
  addONUDevice(name, host, username, password, onuType, config = {}) {
    const encryptedPassword = this.encrypt(password);

    const stmt = this.db.prepare(`
      INSERT INTO onu_devices (
        name, host, username, password_encrypted, onu_type, group_id,
        monitoring_interval, retry_attempts, retry_delay,
        notify_rx_power, rx_power_threshold,
        notify_temp_high, temp_high_threshold,
        notify_temp_low, temp_low_threshold,
        notify_offline,
        show_temperature, show_ui_type, show_tx_power,
        show_port_speeds, show_online_duration, port_selections,
        port_monitoring_config, notify_port_down,
        enabled, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `);

    const result = stmt.run(
      name, host, username, encryptedPassword, onuType, config.groupId || null,
      config.monitoringInterval || 900,
      config.retryAttempts || 3,
      config.retryDelay || 3,
      config.notifyRxPower ? 1 : 0,
      config.rxPowerThreshold || -27.0,
      config.notifyTempHigh ? 1 : 0,
      config.tempHighThreshold || 70.0,
      config.notifyTempLow ? 1 : 0,
      config.tempLowThreshold || 0.0,
      config.notifyOffline ? 1 : 0,
      config.showTemperature ? 1 : 0,
      config.showUIType ? 1 : 0,
      config.showTXPower ? 1 : 0,
      config.showPortSpeeds ? 1 : 0,
      config.showOnlineDuration ? 1 : 0,
      config.portSelections ? JSON.stringify(config.portSelections) : '[]',
      config.portMonitoringConfig ? JSON.stringify(config.portMonitoringConfig) : '{}',
      config.notifyPortDown ? 1 : 0
    );
    return result.lastInsertRowid;
  }

  /**
   * Update ONU device
   */
  updateONUDevice(id, name, host, username, password, onuType, config = {}) {
    const encryptedPassword = password ? this.encrypt(password) : null;

    let sql, params;
    if (encryptedPassword) {
      sql = `
        UPDATE onu_devices 
        SET name = ?, host = ?, username = ?, password_encrypted = ?, onu_type = ?, group_id = ?,
            monitoring_interval = ?, retry_attempts = ?, retry_delay = ?,
            notify_rx_power = ?, rx_power_threshold = ?,
            notify_temp_high = ?, temp_high_threshold = ?,
            notify_temp_low = ?, temp_low_threshold = ?,
            notify_offline = ?,
            show_temperature = ?, show_ui_type = ?, show_tx_power = ?,
            show_port_speeds = ?, show_online_duration = ?, port_selections = ?,
            port_monitoring_config = ?, notify_port_down = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `;
      params = [
        name, host, username, encryptedPassword, onuType, config.groupId || null,
        config.monitoringInterval || 900,
        config.retryAttempts || 3,
        config.retryDelay || 3,
        config.notifyRxPower ? 1 : 0,
        config.rxPowerThreshold || -27.0,
        config.notifyTempHigh ? 1 : 0,
        config.tempHighThreshold || 70.0,
        config.notifyTempLow ? 1 : 0,
        config.tempLowThreshold || 0.0,
        config.notifyOffline ? 1 : 0,
        config.showTemperature ? 1 : 0,
        config.showUIType ? 1 : 0,
        config.showTXPower ? 1 : 0,
        config.showPortSpeeds ? 1 : 0,
        config.showOnlineDuration ? 1 : 0,
        config.portSelections ? JSON.stringify(config.portSelections) : '[]',
        config.portMonitoringConfig ? JSON.stringify(config.portMonitoringConfig) : '{}',
        config.notifyPortDown ? 1 : 0,
        id
      ];
    } else {
      sql = `
        UPDATE onu_devices 
        SET name = ?, host = ?, username = ?, onu_type = ?, group_id = ?,
            monitoring_interval = ?, retry_attempts = ?, retry_delay = ?,
            notify_rx_power = ?, rx_power_threshold = ?,
            notify_temp_high = ?, temp_high_threshold = ?,
            notify_temp_low = ?, temp_low_threshold = ?,
            notify_offline = ?,
            show_temperature = ?, show_ui_type = ?, show_tx_power = ?,
            show_port_speeds = ?, show_online_duration = ?, port_selections = ?,
            port_monitoring_config = ?, notify_port_down = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `;
      params = [
        name, host, username, onuType, config.groupId || null,
        config.monitoringInterval || 900,
        config.retryAttempts || 3,
        config.retryDelay || 3,
        config.notifyRxPower ? 1 : 0,
        config.rxPowerThreshold || -27.0,
        config.notifyTempHigh ? 1 : 0,
        config.tempHighThreshold || 70.0,
        config.notifyTempLow ? 1 : 0,
        config.tempLowThreshold || 0.0,
        config.notifyOffline ? 1 : 0,
        config.showTemperature ? 1 : 0,
        config.showUIType ? 1 : 0,
        config.showTXPower ? 1 : 0,
        config.showPortSpeeds ? 1 : 0,
        config.showOnlineDuration ? 1 : 0,
        config.portSelections ? JSON.stringify(config.portSelections) : '[]',
        config.portMonitoringConfig ? JSON.stringify(config.portMonitoringConfig) : '{}',
        config.notifyPortDown ? 1 : 0,
        id
      ];
    }

    const stmt = this.db.prepare(sql);
    const result = stmt.run(...params);
    return result.changes > 0;
  }

  /**
   * Delete ONU device
   */
  deleteONUDevice(id) {
    const stmt = this.db.prepare('DELETE FROM onu_devices WHERE id = ?');
    const result = stmt.run(id);
    return result.changes > 0;
  }

  /**
   * Get all ONU devices (including MikroTik devices)
   */
  getAllONUDevices() {
    const stmt = this.db.prepare('SELECT * FROM onu_devices WHERE enabled = 1 ORDER BY name');
    const devices = stmt.all();

    return devices.map(device => {
      // Determine device type
      let deviceType = device.device_type;
      if (!deviceType) {
        if (device.onu_type === 'blue') deviceType = 'onu_blue';
        else if (device.onu_type === 'red') deviceType = 'onu_red';
        else if (device.onu_type === 'tenda') deviceType = 'onu_tenda';
        else deviceType = 'onu_red'; // default fallback
      }

      // Base fields common to all devices
      const baseDevice = {
        id: device.id,
        name: device.name,
        host: device.host,
        device_type: deviceType,
        groupId: device.group_id,
        monitoringInterval: device.monitoring_interval,
        retryAttempts: device.retry_attempts,
        retryDelay: device.retry_delay,
        notifyOffline: device.notify_offline === 1,
        isOfflineNotified: device.is_offline_notified === 1,
        consecutiveFailures: device.consecutive_failures,
        createdAt: device.created_at,
        updatedAt: device.updated_at
      };

      // Add device-type-specific fields
      if (deviceType === 'mikrotik_lhg60g') {
        // MikroTik device fields
        baseDevice.mikrotikLhg60gIp = device.mikrotik_lhg60g_ip;
        baseDevice.mikrotikSshPort = device.mikrotik_ssh_port;
        baseDevice.mikrotikTunnelIp = device.mikrotik_tunnel_ip;
        baseDevice.mikrotikSshUsername = device.mikrotik_ssh_username;
        // Don't send encrypted password to client
        baseDevice.notifyRssi = device.notify_rssi === 1;
        baseDevice.rssiThreshold = device.rssi_threshold;
        baseDevice.notifyPortSpeed = device.notify_port_speed === 1;
        baseDevice.portSpeedThreshold = device.port_speed_threshold;
        baseDevice.showRssi = device.show_rssi === 1;
        baseDevice.showMikrotikPortSpeed = device.show_port_speed === 1;
      } else {
        // ONU device fields
        baseDevice.username = device.username;
        baseDevice.password = this.decrypt(device.password_encrypted);
        baseDevice.onuType = device.onu_type;
        baseDevice.notifyRxPower = device.notify_rx_power === 1;
        baseDevice.rxPowerThreshold = device.rx_power_threshold;
        baseDevice.notifyTempHigh = device.notify_temp_high === 1;
        baseDevice.tempHighThreshold = device.temp_high_threshold;
        baseDevice.notifyTempLow = device.notify_temp_low === 1;
        baseDevice.tempLowThreshold = device.temp_low_threshold;
        baseDevice.showTemperature = device.show_temperature === 1;
        baseDevice.showUIType = device.show_ui_type === 1;
        baseDevice.showTXPower = device.show_tx_power === 1;
        baseDevice.showPortSpeeds = device.show_port_speeds === 1;
        baseDevice.showOnlineDuration = device.show_online_duration === 1;
        baseDevice.portSelections = device.port_selections ? JSON.parse(device.port_selections) : [];
        baseDevice.portMonitoringConfig = device.port_monitoring_config ? JSON.parse(device.port_monitoring_config) : {};
        baseDevice.notifyPortDown = device.notify_port_down === 1;
      }

      return baseDevice;
    });
  }

  /**
   * Get ONU device by ID
   */
  getONUDevice(id) {
    const stmt = this.db.prepare('SELECT * FROM onu_devices WHERE id = ?');
    const device = stmt.get(id);

    if (!device) return null;

    return {
      id: device.id,
      name: device.name,
      host: device.host,
      username: device.username,
      password: this.decrypt(device.password_encrypted),
      onuType: device.onu_type,
      groupId: device.group_id,
      monitoringInterval: device.monitoring_interval,
      retryAttempts: device.retry_attempts,
      retryDelay: device.retry_delay,
      notifyRxPower: device.notify_rx_power === 1,
      rxPowerThreshold: device.rx_power_threshold,
      notifyTempHigh: device.notify_temp_high === 1,
      tempHighThreshold: device.temp_high_threshold,
      notifyTempLow: device.notify_temp_low === 1,
      tempLowThreshold: device.temp_low_threshold,
      notifyOffline: device.notify_offline === 1,
      showTemperature: device.show_temperature === 1,
      showUIType: device.show_ui_type === 1,
      showTXPower: device.show_tx_power === 1,
      showPortSpeeds: device.show_port_speeds === 1,
      showOnlineDuration: device.show_online_duration === 1,
      portSelections: device.port_selections ? JSON.parse(device.port_selections) : [],
      portMonitoringConfig: device.port_monitoring_config ? JSON.parse(device.port_monitoring_config) : {},
      notifyPortDown: device.notify_port_down === 1,
      isOfflineNotified: device.is_offline_notified === 1,
      consecutiveFailures: device.consecutive_failures,
      createdAt: device.created_at,
      updatedAt: device.updated_at
    };
  }

  /**
   * Update device notification state
   */
  updateDeviceNotificationState(id, consecutiveFailures, isOfflineNotified) {
    const stmt = this.db.prepare(`
      UPDATE onu_devices 
      SET consecutive_failures = ?, 
          is_offline_notified = ?,
          last_notification_sent = CURRENT_TIMESTAMP
      WHERE id = ?
    `);
    const result = stmt.run(consecutiveFailures, isOfflineNotified ? 1 : 0, id);
    return result.changes > 0;
  }

  /**
   * SMS API Configuration Methods
   */

  getSMSConfig() {
    const stmt = this.db.prepare('SELECT * FROM sms_config WHERE id = 1');
    const config = stmt.get();

    if (config && config.phone_numbers) {
      // Parse phone numbers from comma-separated string
      config.phoneNumbersArray = config.phone_numbers.split(',').map(p => p.trim()).filter(p => p);
    }

    return config;
  }

  saveSMSConfig(apiUrl, phoneNumbers, enabled = true) {
    const existing = this.getSMSConfig();

    // Convert array to comma-separated string if needed
    const phoneNumbersStr = Array.isArray(phoneNumbers)
      ? phoneNumbers.join(', ')
      : phoneNumbers || '';

    if (existing) {
      const stmt = this.db.prepare(`
        UPDATE sms_config 
        SET api_url = ?, phone_numbers = ?, enabled = ?, updated_at = CURRENT_TIMESTAMP 
        WHERE id = 1
      `);
      stmt.run(apiUrl, phoneNumbersStr, enabled ? 1 : 0);
    } else {
      const stmt = this.db.prepare(`
        INSERT INTO sms_config (id, api_url, phone_numbers, enabled) 
        VALUES (1, ?, ?, ?)
      `);
      stmt.run(apiUrl, phoneNumbersStr, enabled ? 1 : 0);
    }
    return true;
  }

  getTelegramConfig() {
    const row = this.db.prepare(`
      SELECT enabled, chat_ids, bot_token_encrypted IS NOT NULL AS has_token
      FROM telegram_config WHERE id = 1
    `).get();
    return {
      enabled: row?.enabled === 1,
      chatIds: row?.chat_ids ? row.chat_ids.split(',') : [],
      hasToken: row?.has_token === 1
    };
  }

  getTelegramToken() {
    const row = this.db.prepare('SELECT bot_token_encrypted FROM telegram_config WHERE id = 1').get();
    return row?.bot_token_encrypted ? this.decrypt(row.bot_token_encrypted) : '';
  }

  saveTelegramConfig({ botToken, chatIds, enabled }) {
    // An empty password field keeps the existing secret on the server.
    this.db.prepare(`
      INSERT INTO telegram_config (id, bot_token_encrypted, chat_ids, enabled)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        bot_token_encrypted = COALESCE(excluded.bot_token_encrypted, telegram_config.bot_token_encrypted),
        chat_ids = excluded.chat_ids,
        enabled = excluded.enabled
    `).run(botToken ? this.encrypt(botToken) : null, chatIds.join(','), enabled ? 1 : 0);
  }

  /**
   * Toggle ONU device enabled status
   */
  toggleONUDevice(id, enabled) {
    const stmt = this.db.prepare('UPDATE onu_devices SET enabled = ? WHERE id = ?');
    const result = stmt.run(enabled ? 1 : 0, id);
    return result.changes > 0;
  }

  /**
   * Group Management Methods
   */

  /**
   * Create a new device group
   */
  createGroup(name) {
    try {
      const stmt = this.db.prepare('INSERT INTO device_groups (name) VALUES (?)');
      const result = stmt.run(name);
      return { id: result.lastInsertRowid, name };
    } catch (error) {
      if (error.message.includes('UNIQUE constraint failed')) {
        throw new Error('Group name already exists');
      }
      throw error;
    }
  }

  /**
   * Get all device groups
   */
  getAllGroups() {
    const stmt = this.db.prepare('SELECT * FROM device_groups ORDER BY name');
    return stmt.all();
  }

  /**
   * Get a device group by ID
   */
  getGroup(id) {
    const stmt = this.db.prepare('SELECT * FROM device_groups WHERE id = ?');
    return stmt.get(id);
  }

  /**
   * Update a device group
   */
  updateGroup(id, name) {
    try {
      const stmt = this.db.prepare('UPDATE device_groups SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?');
      const result = stmt.run(name, id);
      return result.changes > 0;
    } catch (error) {
      if (error.message.includes('UNIQUE constraint failed')) {
        throw new Error('Group name already exists');
      }
      throw error;
    }
  }

  /**
   * Delete a device group
   */
  deleteGroup(id) {
    // First, remove the group_id from all devices in this group
    const updateStmt = this.db.prepare('UPDATE onu_devices SET group_id = NULL WHERE group_id = ?');
    updateStmt.run(id);

    // Then delete the group
    const deleteStmt = this.db.prepare('DELETE FROM device_groups WHERE id = ?');
    const result = deleteStmt.run(id);
    return result.changes > 0;
  }

  /**
   * Assign a device to a group
   */
  assignDeviceToGroup(deviceId, groupId) {
    // First verify the group exists
    if (groupId !== null) {
      const group = this.getGroup(groupId);
      if (!group) {
        throw new Error('Group not found');
      }
    }

    const stmt = this.db.prepare('UPDATE onu_devices SET group_id = ? WHERE id = ?');
    const result = stmt.run(groupId, deviceId);
    return result.changes > 0;
  }

  /**
   * Get all devices in a group
   */
  getDevicesInGroup(groupId) {
    const stmt = this.db.prepare('SELECT * FROM onu_devices WHERE group_id = ?');
    return stmt.all(groupId);
  }

  /**
   * Monitoring Cache Methods
   */

  /**
   * Update monitoring cache for a device
   */
  updateMonitoringCache(deviceId, status, data) {
    const dataStr = data ? JSON.stringify(data) : null;
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO monitoring_cache (device_id, status, data, last_updated)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    `);
    stmt.run(deviceId, status, dataStr);
  }

  /**
   * Get monitoring cache for a device
   */
  getMonitoringCache(deviceId) {
    const stmt = this.db.prepare('SELECT * FROM monitoring_cache WHERE device_id = ?');
    const cache = stmt.get(deviceId);

    if (!cache) return null;

    return {
      deviceId: cache.device_id,
      status: cache.status,
      data: cache.data ? JSON.parse(cache.data) : null,
      lastUpdated: cache.last_updated
    };
  }

  /**
   * Get monitoring cache for all devices
   */
  getAllMonitoringCache() {
    const stmt = this.db.prepare('SELECT * FROM monitoring_cache');
    const caches = stmt.all();

    return caches.map(cache => ({
      deviceId: cache.device_id,
      status: cache.status,
      data: cache.data ? JSON.parse(cache.data) : null,
      lastUpdated: cache.last_updated
    }));
  }

  /**
   * Close database connection
   */
  close() {
    if (this.db) {
      this.db.close();
    }
  }

  /**
   * Get the database instance for session store
   */
  getDb() {
    return this.db;
  }

  /**
   * MikroTik Control Router Configuration Methods
   */

  /**
   * Get MikroTik control router configuration
   */
  getMikroTikControlConfig() {
    const stmt = this.db.prepare('SELECT * FROM mikrotik_control_config WHERE id = 1');
    const config = stmt.get();

    if (!config) return null;

    return {
      id: config.id,
      control_ip: config.control_ip,
      control_username: config.control_username,
      control_password: this.decrypt(config.control_password_encrypted),
      wireguard_interface: config.wireguard_interface,
      lhg60g_ethernet_interface: config.lhg60g_ethernet_interface,
      base_port: config.base_port,
      createdAt: config.created_at,
      updatedAt: config.updated_at
    };
  }

  /**
   * Save MikroTik control router configuration
   */
  saveMikroTikControlConfig(controlIp, username, password, wireguardInterface, lhg60gInterface, basePort = 60001) {
    const encryptedPassword = this.encrypt(password);
    const existing = this.db.prepare('SELECT id FROM mikrotik_control_config WHERE id = 1').get();

    if (existing) {
      const stmt = this.db.prepare(`
        UPDATE mikrotik_control_config 
        SET control_ip = ?, control_username = ?, control_password_encrypted = ?,
            wireguard_interface = ?, lhg60g_ethernet_interface = ?, base_port = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = 1
      `);
      stmt.run(controlIp, username, encryptedPassword, wireguardInterface, lhg60gInterface, basePort);
    } else {
      const stmt = this.db.prepare(`
        INSERT INTO mikrotik_control_config 
        (id, control_ip, control_username, control_password_encrypted, wireguard_interface, lhg60g_ethernet_interface, base_port)
        VALUES (1, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(controlIp, username, encryptedPassword, wireguardInterface, lhg60gInterface, basePort);
    }
    return true;
  }

  /**
   * Add MikroTik LHG60G device
   */
  addMikroTikDevice(name, lhg60gIP, sshPort, sshUsername, sshPassword, tunnelIP, config = {}) {
    const encryptedPassword = this.encrypt(sshPassword);

    const stmt = this.db.prepare(`
      INSERT INTO onu_devices (
        name, host, username, password_encrypted, onu_type, device_type, group_id,
        mikrotik_lhg60g_ip, mikrotik_ssh_port, mikrotik_tunnel_ip,
        mikrotik_ssh_username, mikrotik_ssh_password_encrypted,
        monitoring_interval, retry_attempts, retry_delay,
        notify_rssi, rssi_threshold,
        notify_port_speed, port_speed_threshold,
        notify_offline,
        show_rssi, show_port_speed,
        enabled, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, NULL, 'mikrotik_lhg60g', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `);

    const result = stmt.run(
      name,
      lhg60gIP, // host field (for compatibility)
      sshUsername,
      '', // Empty password_encrypted for compatibility
      config.groupId || null,
      lhg60gIP,
      sshPort,
      tunnelIP,
      sshUsername,
      encryptedPassword,
      config.monitoringInterval || 900,
      config.retryAttempts || 3,
      config.retryDelay || 3,
      config.notifyRssi ? 1 : 0,
      config.rssiThreshold || -66.0,
      config.notifyPortSpeed ? 1 : 0,
      config.portSpeedThreshold || 1000,
      config.notifyOffline ? 1 : 0,
      config.showRssi !== false ? 1 : 0,
      config.showPortSpeed !== false ? 1 : 0
    );
    return result.lastInsertRowid;
  }

  /**
   * Update MikroTik LHG60G device
   */
  updateMikroTikDevice(id, name, lhg60gIP, sshPort, sshUsername, sshPassword, tunnelIP, config = {}) {
    const encryptedPassword = sshPassword ? this.encrypt(sshPassword) : null;

    let sql, params;
    if (encryptedPassword) {
      sql = `
        UPDATE onu_devices 
        SET name = ?, host = ?, mikrotik_lhg60g_ip = ?, mikrotik_ssh_port = ?,
            mikrotik_tunnel_ip = ?, mikrotik_ssh_username = ?, mikrotik_ssh_password_encrypted = ?,
            group_id = ?,
            monitoring_interval = ?, retry_attempts = ?, retry_delay = ?,
            notify_rssi = ?, rssi_threshold = ?,
            notify_port_speed = ?, port_speed_threshold = ?,
            notify_offline = ?,
            show_rssi = ?, show_port_speed = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `;
      params = [
        name, lhg60gIP, lhg60gIP, sshPort, tunnelIP, sshUsername, encryptedPassword,
        config.groupId || null,
        config.monitoringInterval || 900,
        config.retryAttempts || 3,
        config.retryDelay || 3,
        config.notifyRssi ? 1 : 0,
        config.rssiThreshold || -66.0,
        config.notifyPortSpeed ? 1 : 0,
        config.portSpeedThreshold || 1000,
        config.notifyOffline ? 1 : 0,
        config.showRssi !== false ? 1 : 0,
        config.showPortSpeed !== false ? 1 : 0,
        id
      ];
    } else {
      sql = `
        UPDATE onu_devices 
        SET name = ?, host = ?, mikrotik_lhg60g_ip = ?, mikrotik_ssh_port = ?,
            mikrotik_tunnel_ip = ?, mikrotik_ssh_username = ?,
            group_id = ?,
            monitoring_interval = ?, retry_attempts = ?, retry_delay = ?,
            notify_rssi = ?, rssi_threshold = ?,
            notify_port_speed = ?, port_speed_threshold = ?,
            notify_offline = ?,
            show_rssi = ?, show_port_speed = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `;
      params = [
        name, lhg60gIP, lhg60gIP, sshPort, tunnelIP, sshUsername,
        config.groupId || null,
        config.monitoringInterval || 900,
        config.retryAttempts || 3,
        config.retryDelay || 3,
        config.notifyRssi ? 1 : 0,
        config.rssiThreshold || -66.0,
        config.notifyPortSpeed ? 1 : 0,
        config.portSpeedThreshold || 1000,
        config.notifyOffline ? 1 : 0,
        config.showRssi !== false ? 1 : 0,
        config.showPortSpeed !== false ? 1 : 0,
        id
      ];
    }

    const stmt = this.db.prepare(sql);
    const result = stmt.run(...params);
    return result.changes > 0;
  }

  /**
   * Get device with decrypted MikroTik credentials
   */
  getDeviceWithCredentials(id) {
    const stmt = this.db.prepare('SELECT * FROM onu_devices WHERE id = ?');
    const device = stmt.get(id);

    if (!device) return null;

    // Determine device type
    let deviceType = device.device_type;
    if (!deviceType) {
      if (device.onu_type === 'blue') deviceType = 'onu_blue';
      else if (device.onu_type === 'red') deviceType = 'onu_red';
      else if (device.onu_type === 'tenda') deviceType = 'onu_tenda';
      else deviceType = 'onu_red'; // default fallback
    }

    const baseDevice = {
      id: device.id,
      name: device.name,
      host: device.host,
      device_type: deviceType,
      groupId: device.group_id,
      monitoringInterval: device.monitoring_interval,
      retryAttempts: device.retry_attempts,
      retryDelay: device.retry_delay,
      notifyOffline: device.notify_offline === 1,
      isOfflineNotified: device.is_offline_notified === 1,
      consecutiveFailures: device.consecutive_failures
    };

    // Add device-type-specific fields
    if (device.device_type === 'mikrotik_lhg60g') {
      baseDevice.mikrotik_lhg60g_ip = device.mikrotik_lhg60g_ip;
      baseDevice.mikrotik_ssh_port = device.mikrotik_ssh_port;
      baseDevice.mikrotik_tunnel_ip = device.mikrotik_tunnel_ip;
      baseDevice.mikrotik_ssh_username = device.mikrotik_ssh_username;
      baseDevice.mikrotik_ssh_password = device.mikrotik_ssh_password_encrypted ?
        this.decrypt(device.mikrotik_ssh_password_encrypted) : '';
      baseDevice.notifyRssi = device.notify_rssi === 1;
      baseDevice.rssiThreshold = device.rssi_threshold;
      baseDevice.notifyPortSpeed = device.notify_port_speed === 1;
      baseDevice.portSpeedThreshold = device.port_speed_threshold;
      baseDevice.showRssi = device.show_rssi === 1;
      baseDevice.showPortSpeed = device.show_port_speed === 1;
    } else {
      // ONU device fields
      baseDevice.username = device.username;
      baseDevice.password = this.decrypt(device.password_encrypted);
      baseDevice.onuType = device.onu_type;
      baseDevice.notifyRxPower = device.notify_rx_power === 1;
      baseDevice.rxPowerThreshold = device.rx_power_threshold;
      baseDevice.notifyTempHigh = device.notify_temp_high === 1;
      baseDevice.tempHighThreshold = device.temp_high_threshold;
      baseDevice.notifyTempLow = device.notify_temp_low === 1;
      baseDevice.tempLowThreshold = device.temp_low_threshold;
      baseDevice.showTemperature = device.show_temperature === 1;
      baseDevice.showUIType = device.show_ui_type === 1;
      baseDevice.showTXPower = device.show_tx_power === 1;
      baseDevice.showPortSpeeds = device.show_port_speeds === 1;
      baseDevice.showOnlineDuration = device.show_online_duration === 1;
      baseDevice.portSelections = device.port_selections ? JSON.parse(device.port_selections) : [];
      baseDevice.portMonitoringConfig = device.port_monitoring_config ? JSON.parse(device.port_monitoring_config) : {};
      baseDevice.notifyPortDown = device.notify_port_down === 1;
    }

    return baseDevice;
  }

  /**
   * Reboot schedule CRUD
   */
  getAllRebootSchedules() {
    const stmt = this.db.prepare(`
      SELECT s.*, d.name AS device_name, d.host AS device_host, d.onu_type,
             d.group_id, g.name AS group_name
      FROM device_reboot_schedules s
      JOIN onu_devices d ON d.id = s.device_id
      LEFT JOIN device_groups g ON g.id = d.group_id
      ORDER BY d.name
    `);
    return stmt.all().map((row) => this.mapRebootScheduleRow(row));
  }

  getRebootSchedule(deviceId) {
    const stmt = this.db.prepare(`
      SELECT s.*, d.name AS device_name, d.host AS device_host, d.onu_type,
             d.group_id, g.name AS group_name
      FROM device_reboot_schedules s
      JOIN onu_devices d ON d.id = s.device_id
      LEFT JOIN device_groups g ON g.id = d.group_id
      WHERE s.device_id = ?
    `);
    const row = stmt.get(deviceId);
    return row ? this.mapRebootScheduleRow(row) : null;
  }

  parseDayTimes(raw) {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (err) {
      return null;
    }
  }

  mapRebootScheduleRow(row) {
    return {
      deviceId: row.device_id,
      enabled: row.enabled === 1,
      daysMask: row.days_mask,
      timeLocal: row.time_local,
      usePerDay: row.use_per_day === 1,
      dayTimes: this.parseDayTimes(row.day_times),
      notifyOnFailure: row.notify_on_failure === 1,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunMessage: row.last_run_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deviceName: row.device_name,
      deviceHost: row.device_host,
      onuType: row.onu_type,
      groupId: row.group_id,
      groupName: row.group_name
    };
  }

  upsertRebootSchedule(deviceId, schedule) {
    const usePerDay = schedule.usePerDay ? 1 : 0;
    const dayTimesJson = usePerDay && schedule.dayTimes
      ? JSON.stringify(schedule.dayTimes)
      : null;
    const existing = this.getRebootSchedule(deviceId);
    if (existing) {
      const stmt = this.db.prepare(`
        UPDATE device_reboot_schedules
        SET enabled = ?, days_mask = ?, time_local = ?, use_per_day = ?, day_times = ?,
            notify_on_failure = ?, updated_at = CURRENT_TIMESTAMP
        WHERE device_id = ?
      `);
      stmt.run(
        schedule.enabled ? 1 : 0,
        schedule.daysMask,
        schedule.timeLocal,
        usePerDay,
        dayTimesJson,
        schedule.notifyOnFailure ? 1 : 0,
        deviceId
      );
    } else {
      const stmt = this.db.prepare(`
        INSERT INTO device_reboot_schedules (
          device_id, enabled, days_mask, time_local, use_per_day, day_times, notify_on_failure
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        deviceId,
        schedule.enabled ? 1 : 0,
        schedule.daysMask,
        schedule.timeLocal,
        usePerDay,
        dayTimesJson,
        schedule.notifyOnFailure ? 1 : 0
      );
    }
    return this.getRebootSchedule(deviceId);
  }

  deleteRebootSchedule(deviceId) {
    const stmt = this.db.prepare('DELETE FROM device_reboot_schedules WHERE device_id = ?');
    const result = stmt.run(deviceId);
    return result.changes > 0;
  }

  updateRebootScheduleRun(deviceId, status, message) {
    const stmt = this.db.prepare(`
      UPDATE device_reboot_schedules
      SET last_run_at = CURRENT_TIMESTAMP,
          last_run_status = ?,
          last_run_message = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE device_id = ?
    `);
    stmt.run(status, message, deviceId);
  }

  addRebootLog(deviceId, scheduledFor, status, message) {
    const stmt = this.db.prepare(`
      INSERT INTO device_reboot_log (device_id, scheduled_for, status, message)
      VALUES (?, ?, ?, ?)
    `);
    const result = stmt.run(deviceId, scheduledFor, status, message);
    return result.lastInsertRowid;
  }

  getRebootLogs(deviceId, limit = 50) {
    const stmt = this.db.prepare(`
      SELECT * FROM device_reboot_log
      WHERE device_id = ?
      ORDER BY started_at DESC
      LIMIT ?
    `);
    return stmt.all(deviceId, limit).map((row) => ({
      id: row.id,
      deviceId: row.device_id,
      scheduledFor: row.scheduled_for,
      startedAt: row.started_at,
      status: row.status,
      message: row.message
    }));
  }

  getEnabledRebootSchedules() {
    const stmt = this.db.prepare(`
      SELECT s.*, d.name AS device_name, d.host AS device_host, d.onu_type,
             d.username, d.password_encrypted, d.enabled AS device_enabled,
             d.group_id, g.name AS group_name
      FROM device_reboot_schedules s
      JOIN onu_devices d ON d.id = s.device_id
      LEFT JOIN device_groups g ON g.id = d.group_id
      WHERE s.enabled = 1 AND d.enabled = 1 AND d.onu_type IN ('blue', 'red', 'tenda')
    `);
    return stmt.all().map((row) => ({
      ...this.mapRebootScheduleRow(row),
      username: row.username,
      password: this.decrypt(row.password_encrypted),
      deviceEnabled: row.device_enabled === 1
    }));
  }
}

module.exports = DatabaseManager;
