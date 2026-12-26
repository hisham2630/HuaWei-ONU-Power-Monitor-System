const axios = require('axios');

/**
 * Notification Service
 * Delivers monitoring and reboot alerts through independently configured channels.
 */

class NotificationService {
  constructor(database) {
    this.db = database;
  }

  /**
   * Get formatted device name with group name if available
   */
  getFormattedDeviceName(device) {
    if (device.groupId) {
      try {
        const group = this.db.getGroup(device.groupId);
        if (group && group.name) {
          return `${group.name} - ${device.name}`;
        }
      } catch (error) {
        console.warn(`Failed to get group name for device ${device.name}:`, error.message);
      }
    }
    return device.name;
  }

  /**
   * Send SMS notification using the configured API
   */
  async sendSMS(phone, message) {
    try {
      const config = this.db.getSMSConfig();
      
      if (!config || config.enabled !== 1) {
        console.log('SMS notifications are disabled');
        return false;
      }

      if (!config.api_url) {
        console.log('SMS API URL not configured');
        return false;
      }

      // Strip the + prefix from phone number if present (some SMS APIs don't accept it)
      const cleanPhone = phone.replace(/^\+/, '');

      // Replace placeholders in the API URL
      // Encode both phone number and message for proper URL formatting
      const url = config.api_url
        .replace('{phone}', encodeURIComponent(cleanPhone))
        .replace('{message}', encodeURIComponent(message));

      console.log(`Sending SMS notification to ${phone} (cleaned: ${cleanPhone}): ${message}`);
      console.log(`API URL: ${url}`);

      // Make HTTP GET request to the SMS API
      const response = await axios.get(url, {
        timeout: 10000,
        validateStatus: (status) => status < 500
      });

      console.log(`SMS API Response Status: ${response.status}`);
      console.log(`SMS API Response Data:`, response.data);

      if (response.status === 200) {
        console.log('✓ SMS sent successfully');
        return true;
      } else {
        console.log(`✗ SMS API returned status ${response.status}`);
        console.log(`Response: ${JSON.stringify(response.data)}`);
        return false;
      }
    } catch (error) {
      console.error('✗ Failed to send SMS:', error.message);
      return false;
    }
  }

  /**
   * Send notification to all configured phone numbers
   */
  async sendSMSToAll(message) {
    const config = this.db.getSMSConfig();
    
    if (!config || config.enabled !== 1) {
      console.log('SMS notifications are disabled');
      return false;
    }

    if (!config.phone_numbers || !config.phoneNumbersArray || config.phoneNumbersArray.length === 0) {
      console.log('No phone numbers configured for SMS notifications');
      return false;
    }

    console.log(`Sending notification to ${config.phoneNumbersArray.length} recipient(s)`);
    
    const results = [];
    for (const phone of config.phoneNumbersArray) {
      const success = await this.sendSMS(phone, message);
      results.push({ phone, success });
    }
    
    const successCount = results.filter(r => r.success).length;
    console.log(`Successfully sent ${successCount}/${results.length} notifications`);
    
    return successCount > 0;
  }

  async sendTelegram(botToken, chatIds, message) {
    // Telegram includes the token in the URL. Never log Axios errors or response bodies.
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const text = Array.from(message).slice(0, 4096).join('');
    const failures = [];
    for (const chatId of chatIds) {
      let code;
      try {
        const response = await axios.post(url, {
          chat_id: chatId,
          text,
          link_preview_options: { is_disabled: true }
        }, { timeout: 10000, maxRedirects: 0, validateStatus: () => true });
        if (response.status === 200 && response.data?.ok === true) continue;
        code = response.data?.error_code || response.status;
      } catch {
        code = 0;
      }

      const reason = {
        0: 'Could not reach Telegram',
        400: 'Check the chat ID and start the bot or add it to the chat',
        401: 'Check the bot token',
        403: 'The bot cannot post in this chat',
        404: 'Check the bot token',
        429: 'Telegram rate limit reached. Try again later'
      }[code] || 'Telegram rejected the message';
      failures.push({ chatId, reason });
      console.warn(`Telegram delivery failed for ${chatId}: ${reason}`);
    }
    return { sent: chatIds.length - failures.length, failures };
  }

  async sendTelegramToAll(message) {
    const { enabled, chatIds } = this.db.getTelegramConfig();
    if (!enabled || !chatIds.length) return false;
    const botToken = this.db.getTelegramToken();
    if (!botToken) throw new Error('Missing Telegram token');
    const result = await this.sendTelegram(botToken, chatIds, message);
    return result.sent > 0;
  }

  async sendNotificationToAll(message) {
    const [sms, telegram] = await Promise.allSettled([
      this.sendSMSToAll(message),
      this.sendTelegramToAll(message)
    ]);
    if (sms.status === 'rejected') console.error('Failed to process SMS notifications');
    if (telegram.status === 'rejected') console.error('Failed to process Telegram notifications');
    return sms.value === true || telegram.value === true;
  }

  /**
   * Check if notification should be sent based on monitoring data
   */
  shouldNotify(device, monitoringData) {
    // Route to appropriate checker based on device type
    if (device.device_type === 'mikrotik_lhg60g') {
      return this.shouldNotifyMikroTik(device, monitoringData);
    } else {
      return this.shouldNotifyONU(device, monitoringData);
    }
  }

  /**
   * Check if notification should be sent for MikroTik devices
   */
  shouldNotifyMikroTik(device, monitoringData) {
    const alerts = [];
    const formattedDeviceName = this.getFormattedDeviceName(device);

    console.log(`Checking MikroTik notifications for device ${formattedDeviceName}:`);
    console.log(`  Monitoring data:`, monitoringData);

    // Check RSSI
    if (device.notifyRssi && monitoringData.rssi !== null && monitoringData.rssi !== undefined) {
      console.log(`  RSSI Check: enabled=${device.notifyRssi}, value=${monitoringData.rssi}, threshold=${device.rssiThreshold}`);
      
      if (monitoringData.rssi < device.rssiThreshold) {
        alerts.push({
          type: 'rssi_low',
          message: `Low RSSI Alert: ${formattedDeviceName} - Current: ${monitoringData.rssi} dBm, Threshold: ${device.rssiThreshold} dBm`
        });
        console.log(`  ✓ Low RSSI alert triggered!`);
      } else {
        console.log(`  ✗ RSSI alert NOT triggered (${monitoringData.rssi} >= ${device.rssiThreshold})`);
      }
    } else {
      console.log(`  RSSI notifications disabled or no data`);
    }

    // Check Port Speed
    if (device.notifyPortSpeed && monitoringData.portSpeed !== null && monitoringData.portSpeed !== undefined) {
      console.log(`  Port Speed Check: enabled=${device.notifyPortSpeed}, value=${monitoringData.portSpeed}, threshold=${device.portSpeedThreshold}`);
      
      if (monitoringData.portSpeed < device.portSpeedThreshold) {
        alerts.push({
          type: 'port_speed_low',
          message: `Port Speed Alert: ${formattedDeviceName} - Current: ${monitoringData.portSpeed} Mbps, Threshold: ${device.portSpeedThreshold} Mbps`
        });
        console.log(`  ✓ Port speed alert triggered!`);
      } else {
        console.log(`  ✗ Port speed alert NOT triggered (${monitoringData.portSpeed} >= ${device.portSpeedThreshold})`);
      }
    } else {
      console.log(`  Port speed notifications disabled or no data`);
    }

    console.log(`  Total alerts: ${alerts.length}`);
    return alerts;
  }

  /**
   * Check if notification should be sent for ONU devices
   */
  shouldNotifyONU(device, monitoringData) {
    const alerts = [];
    const formattedDeviceName = this.getFormattedDeviceName(device);

    console.log(`Checking ONU notifications for device ${formattedDeviceName}:`);
    console.log(`  Monitoring data:`, monitoringData);

    // Check RX Power
    if (device.notifyRxPower && monitoringData.currentValue) {
      // Check if RX power is missing (-- dBm indicates no optical signal)
      if (monitoringData.currentValue.includes('--')) {
        alerts.push({
          type: 'rx_power_none',
          message: `No RX Power Alert: ${formattedDeviceName} - No optical signal detected (${monitoringData.currentValue})`
        });
        console.log(`  ✓ No RX Power alert triggered! (-- dBm)`);
      } else {
        // Extract RX power value including negative sign
        const match = monitoringData.currentValue.match(/(-?[\d.]+)/);
        const rxPower = match ? parseFloat(match[1]) : NaN;
        console.log(`  RX Power Check: enabled=${device.notifyRxPower}, value=${rxPower}, threshold=${device.rxPowerThreshold}`);
        
        if (!isNaN(rxPower) && rxPower < device.rxPowerThreshold) {
          alerts.push({
            type: 'rx_power',
            message: `Low RX Power Alert: ${formattedDeviceName} - Current: ${monitoringData.currentValue}, Threshold: ${device.rxPowerThreshold} dBm`
          });
          console.log(`  ✓ RX Power alert triggered!`);
        } else {
          console.log(`  ✗ RX Power alert NOT triggered (${rxPower} >= ${device.rxPowerThreshold})`);
        }
      }
    } else {
      console.log(`  RX Power notifications disabled or no data`);
    }

    // Check High Temperature
    if (device.notifyTempHigh && monitoringData.temperature) {
      const temp = parseFloat(monitoringData.temperature.match(/([\d.]+)/)?.[1]);
      console.log(`  Temp High Check: enabled=${device.notifyTempHigh}, value=${temp}, threshold=${device.tempHighThreshold}`);
      
      if (!isNaN(temp) && temp > device.tempHighThreshold) {
        alerts.push({
          type: 'temp_high',
          message: `High Temperature Alert: ${formattedDeviceName} - Current: ${monitoringData.temperature}, Threshold: ${device.tempHighThreshold}°C`
        });
        console.log(`  ✓ High temp alert triggered!`);
      }
    }

    // Check Low Temperature
    if (device.notifyTempLow && monitoringData.temperature) {
      const temp = parseFloat(monitoringData.temperature.match(/([\d.]+)/)?.[1]);
      console.log(`  Temp Low Check: enabled=${device.notifyTempLow}, value=${temp}, threshold=${device.tempLowThreshold}`);
      
      if (!isNaN(temp) && temp < device.tempLowThreshold) {
        alerts.push({
          type: 'temp_low',
          message: `Low Temperature Alert: ${formattedDeviceName} - Current: ${monitoringData.temperature}, Threshold: ${device.tempLowThreshold}°C`
        });
        console.log(`  ✓ Low temp alert triggered!`);
      }
    }

    // Check Ethernet Port Status
    if (device.notifyPortDown && monitoringData.portSpeeds && device.portMonitoringConfig) {
      console.log(`  Port Status Check: enabled=${device.notifyPortDown}`);
      
      // Check each configured port
      for (const [portNum, config] of Object.entries(device.portMonitoringConfig)) {
        if (config && config.notifyDown) {
          const portKey = `eth${portNum}-speed`;
          const portSpeed = monitoringData.portSpeeds[portKey];
          
          console.log(`    Port ${portNum} Check: speed=${portSpeed}, config=${JSON.stringify(config)}`);
          
          // If port speed is 0 or undefined, the port is down
          if (portSpeed === 0 || portSpeed === undefined) {
            alerts.push({
              type: 'port_down',
              message: `Port Down Alert: ${formattedDeviceName} - Ethernet Port ${portNum} is down`
            });
            console.log(`    ✓ Port ${portNum} down alert triggered!`);
          }
          
          // Check if port speed is below the configured threshold
          if (config.speed && portSpeed > 0 && portSpeed < parseInt(config.speed)) {
            alerts.push({
              type: 'port_speed',
              message: `Port Speed Alert: ${formattedDeviceName} - Ethernet Port ${portNum} speed (${portSpeed} Mbps) is below threshold (${config.speed} Mbps)`
            });
            console.log(`    ✓ Port ${portNum} speed alert triggered!`);
          }
        }
      }
    } else {
      console.log(`  Port monitoring disabled or no data`);
    }

    console.log(`  Total alerts: ${alerts.length}`);
    return alerts;
  }

  /**
   * Process monitoring result and send notifications if needed
   */
  async processMonitoringResult(device, result) {
    const formattedDeviceName = this.getFormattedDeviceName(device);
    const deviceHost = device.device_type === 'mikrotik_lhg60g' ? device.mikrotik_lhg60g_ip : device.host;
    
    if (!result.success) {
      // Handle device offline
      if (device.notifyOffline) {
        // Increment consecutive failures
        const newFailures = (device.consecutiveFailures || 0) + 1;
        
        // Check if we've reached the threshold
        if (newFailures >= device.retryAttempts && !device.isOfflineNotified) {
          // Send offline notification
          const message = `Device Offline: ${formattedDeviceName} at ${deviceHost} is not responding after ${newFailures} attempts.`;
          const delivered = await this.sendNotificationToAll(message);
          // Retry on the next failed check if no recipient received the alert.
          this.db.updateDeviceNotificationState(device.id, newFailures, delivered);
        } else {
          // Just update failure count
          this.db.updateDeviceNotificationState(device.id, newFailures, device.isOfflineNotified);
        }
      }
      return;
    }

    // Device is online
    if (device.notifyOffline && device.isOfflineNotified) {
      // Device came back online
      const message = `Device Online: ${formattedDeviceName} at ${deviceHost} is back online.`;
      await this.sendNotificationToAll(message);
      
      // Reset notification state
      this.db.updateDeviceNotificationState(device.id, 0, false);
    } else if (device.consecutiveFailures > 0) {
      // Reset failure count
      this.db.updateDeviceNotificationState(device.id, 0, false);
    }

    // Check for threshold alerts
    const alerts = this.shouldNotify(device, result.data);
    
    for (const alert of alerts) {
      console.log(`Alert triggered: ${alert.type} - ${alert.message}`);
      await this.sendNotificationToAll(alert.message);
    }
  }
}

module.exports = NotificationService;
