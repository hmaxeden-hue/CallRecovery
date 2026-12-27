import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../src/config.js';

const validEnv = {
  VAPI_WEBHOOK_SECRET: 'secret',
  OWNER_PHONE: '+41790000000',
};

describe('loadConfig', () => {
  it('applies the documented defaults', () => {
    expect(loadConfig(validEnv)).toEqual({
      vapiWebhookSecret: 'secret',
      vapiSignatureMode: 'shared_secret',
      whatsappProvider: 'stub',
      ownerPhone: '+41790000000',
      databasePath: './data/recovery.sqlite',
      port: 3000,
      timeZone: 'Europe/Zurich',
      customerCooldownMinutes: 60,
      businessName: 'Testbetrieb',
      allowedPhonePrefixes: ['+41'],
    });
  });

  it('normalizes the owner phone number', () => {
    expect(loadConfig({ ...validEnv, OWNER_PHONE: '0041 79 000 00 00' }).ownerPhone).toBe(
      '+41790000000',
    );
  });

  it('coerces PORT to a number', () => {
    expect(loadConfig({ ...validEnv, PORT: '8080' }).port).toBe(8080);
  });

  it('reports every problem at once instead of one per restart', () => {
    try {
      loadConfig({ OWNER_PHONE: '0791234567', PORT: 'nope' });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problems = (error as ConfigError).problems.join('\n');
      expect(problems).toContain('VAPI_WEBHOOK_SECRET');
      expect(problems).toContain('OWNER_PHONE');
      expect(problems).toContain('PORT');
    }
  });

  it('leaves twilio config absent for the stub provider', () => {
    expect(loadConfig(validEnv).twilio).toBeUndefined();
  });

  describe('with WHATSAPP_PROVIDER=twilio', () => {
    const twilioEnv = {
      ...validEnv,
      WHATSAPP_PROVIDER: 'twilio',
      BUSINESS_NAME: 'Getränke Muster',
      DATA_RETENTION_DAYS: '90',
      TWILIO_ACCOUNT_SID: 'ACxxx',
      TWILIO_AUTH_TOKEN: 'token',
      TWILIO_WHATSAPP_FROM: '+41445556677',
      TWILIO_CONTENT_SID_CUSTOMER_MISSED_CALL: 'HX1',
      TWILIO_CONTENT_SID_CUSTOMER_INCOMPLETE_ORDER: 'HX2',
      TWILIO_CONTENT_SID_OWNER_LOST_ORDER: 'HX3',
      TWILIO_CONTENT_SID_OWNER_UNDELIVERABLE: 'HX4',
      TWILIO_CONTENT_SID_OWNER_CUSTOMER_REPLY: 'HX5',
    };

    it('builds the twilio config with a content sid per template key', () => {
      expect(loadConfig(twilioEnv).twilio).toEqual({
        accountSid: 'ACxxx',
        authToken: 'token',
        whatsappFrom: '+41445556677',
        contentSids: {
          customer_missed_call: 'HX1',
          customer_incomplete_order: 'HX2',
          owner_lost_order: 'HX3',
          owner_undeliverable: 'HX4',
          owner_customer_reply: 'HX5',
        },
      });
    });

    it('refuses to start when credentials are missing', () => {
      expect(() => loadConfig({ ...validEnv, WHATSAPP_PROVIDER: 'twilio' })).toThrow(ConfigError);
    });

    it('names base and provider problems in the same pass', () => {
      try {
        loadConfig({ WHATSAPP_PROVIDER: 'twilio', OWNER_PHONE: '+41790000000' });
        expect.unreachable('should have thrown');
      } catch (error) {
        const problems = (error as ConfigError).problems.join('\n');
        expect(problems).toContain('VAPI_WEBHOOK_SECRET');
        expect(problems).toContain('TWILIO_ACCOUNT_SID');
        expect(problems).toContain('TWILIO_CONTENT_SID_OWNER_UNDELIVERABLE');
      }
    });

    it('insists on a business name and a deletion period before writing to real customers', () => {
      expect(() => loadConfig({ ...twilioEnv, BUSINESS_NAME: ' ' })).toThrow(/BUSINESS_NAME/);
      expect(() => loadConfig({ ...twilioEnv, DATA_RETENTION_DAYS: '' })).toThrow(
        /DATA_RETENTION_DAYS/,
      );
      expect(loadConfig(twilioEnv)).toMatchObject({
        businessName: 'Getränke Muster',
        dataRetentionDays: 90,
      });
    });

    it('catches pasted ids of the wrong kind', () => {
      expect(() => loadConfig({ ...twilioEnv, TWILIO_ACCOUNT_SID: 'SKxxx' })).toThrow(/AC/);
      expect(() =>
        loadConfig({ ...twilioEnv, TWILIO_CONTENT_SID_OWNER_LOST_ORDER: 'MG123' }),
      ).toThrow(/HX/);
    });
  });

  it('takes a cooldown in minutes, and 0 to turn it off', () => {
    const minutes = (value: string) =>
      loadConfig({ ...validEnv, CUSTOMER_COOLDOWN_MINUTES: value }).customerCooldownMinutes;
    expect(minutes('')).toBe(60);
    expect(minutes('0')).toBe(0);
    expect(minutes('15')).toBe(15);
    expect(() => minutes('-5')).toThrow(/CUSTOMER_COOLDOWN_MINUTES/);
    expect(() => minutes('bald')).toThrow(/CUSTOMER_COOLDOWN_MINUTES/);
  });

  it('takes country codes as a list and rejects anything else', () => {
    const prefixes = (value: string) =>
      loadConfig({ ...validEnv, ALLOWED_PHONE_PREFIXES: value }).allowedPhonePrefixes;
    expect(prefixes('')).toEqual(['+41']);
    expect(prefixes('+41, +423')).toEqual(['+41', '+423']);
    expect(() => prefixes('41')).toThrow(/ALLOWED_PHONE_PREFIXES/);
    expect(() => prefixes('+41,')).toThrow(/ALLOWED_PHONE_PREFIXES/);
  });

  it('never deletes anything unless a period is set, and refuses a dangerously short one', () => {
    expect(loadConfig(validEnv).dataRetentionDays).toBeUndefined();
    expect(() => loadConfig({ ...validEnv, DATA_RETENTION_DAYS: '1' })).toThrow(
      /DATA_RETENTION_DAYS/,
    );
  });

  describe('PUBLIC_BASE_URL', () => {
    it('is optional, and an empty value means unset', () => {
      expect(loadConfig({ ...validEnv, PUBLIC_BASE_URL: '' }).publicBaseUrl).toBeUndefined();
    });

    it('drops a trailing slash', () => {
      expect(
        loadConfig({ ...validEnv, PUBLIC_BASE_URL: 'https://demo.ngrok-free.app/' }).publicBaseUrl,
      ).toBe('https://demo.ngrok-free.app');
    });

    it.each(['http://demo.test', 'demo.test', 'https://demo.test/webhooks/vapi'])(
      'rejects %s',
      (value) => {
        expect(() => loadConfig({ ...validEnv, PUBLIC_BASE_URL: value })).toThrow(/PUBLIC_BASE_URL/);
      },
    );
  });

  describe('sandbox mode (TWILIO_ALLOW_FREEFORM)', () => {
    const sandboxEnv = {
      ...validEnv,
      WHATSAPP_PROVIDER: 'twilio',
      TWILIO_ACCOUNT_SID: 'ACxxx',
      TWILIO_AUTH_TOKEN: 'token',
      TWILIO_WHATSAPP_FROM: '+1 415 523 8886',
      TWILIO_ALLOW_FREEFORM: 'true',
    };

    it('needs no content sids', () => {
      expect(loadConfig(sandboxEnv).twilio).toMatchObject({
        whatsappFrom: '+14155238886',
        sandboxFreeform: true,
      });
    });

    it('is refused for any sender other than the sandbox', () => {
      expect(() => loadConfig({ ...sandboxEnv, TWILIO_WHATSAPP_FROM: '+41445556677' })).toThrow(
        /Sandbox/,
      );
    });

    it('is refused in production', () => {
      expect(() => loadConfig({ ...sandboxEnv, NODE_ENV: 'production' })).toThrow(/gesperrt/);
    });

    it('is off unless it says exactly "true"', () => {
      expect(() => loadConfig({ ...sandboxEnv, TWILIO_ALLOW_FREEFORM: '1' })).toThrow(
        /TWILIO_ALLOW_FREEFORM/,
      );
      expect(() => loadConfig({ ...sandboxEnv, TWILIO_ALLOW_FREEFORM: '' })).toThrow(
        /TWILIO_CONTENT_SID/,
      );
    });
  });

  it('rejects an unknown provider, signature mode or time zone', () => {
    expect(() => loadConfig({ ...validEnv, WHATSAPP_PROVIDER: 'signal' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...validEnv, VAPI_SIGNATURE_MODE: 'none' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...validEnv, TIMEZONE: 'Mars/Olympus' })).toThrow(ConfigError);
  });
});
