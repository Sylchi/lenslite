//! MESH time-credit program.
//!
//! MESH is time: a device earns `micros_per_ms` MESH for every millisecond it
//! is provably online, and pays `micros_per_symbol` MESH per symbol to the
//! serving node that relays data for it. There is no USDC reserve and no
//! admin mint: supply only grows through witnessed uptime claims.
//!
//! Instructions:
//!   0. Initialize      - create the config PDA and the PDA-owned MESH mint
//!   1. ClaimUptime     - witnesses co-sign an online-time claim; mint MESH
//!   2. PaySymbols      - sender pays a serving node per symbol transferred
//!   3. OpenEscrow      - buyer locks MESH for a provider/lease
//!   4. ReleaseEscrow   - buyer, or provider after release_after, takes funds
//!   5. RefundEscrow    - buyer reclaims an unreleased escrow
//!
//! Witnesses are ordinary signer accounts on the claim transaction. Any mesh
//! node can be a witness/relay; the config sets the minimum distinct count.
//! The presence PDA caps each claim to `max_claim_ms` and to wall-clock time
//! elapsed since the previous claim, so an offline gap cannot be claimed
//! retroactively. Uniqueness of one human/device per key remains an economic
//! and identity policy (hardware-backed device keys, attestation), not
//! something a chain can prove for arbitrary keys.

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    declare_id,
    entrypoint,
    entrypoint::ProgramResult,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    program_pack::Pack,
    pubkey,
    pubkey::Pubkey,
    rent::Rent,
    system_instruction,
    sysvar::Sysvar,
};
use spl_token::state::Mint;

declare_id!("25rimnZMWVg8DjGKkPvZsxoPbcZ93hY81BVURhiiekmc");

pub const CONFIG_SEED: &[u8] = b"mesh-config";
pub const MINT_SEED: &[u8] = b"mesh-mint";
pub const PRESENCE_SEED: &[u8] = b"mesh-presence";
pub const ESCROW_SEED: &[u8] = b"mesh-escrow";

pub const ATA_PROGRAM_ID: Pubkey = pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

pub const CONFIG_SPACE: usize = 64;
pub const PRESENCE_SPACE: usize = 64;
pub const ESCROW_SPACE: usize = 136;
pub const MESH_DECIMALS: u8 = 6;
pub const MAX_WITNESSES: usize = 16;
pub const MAX_CLAIM_MS_LIMIT: u64 = 86_400_000; // 24 hours per claim
pub const ESCROW_OPEN: u8 = 0;
pub const ESCROW_RELEASED: u8 = 1;
pub const ESCROW_REFUNDED: u8 = 2;

// Config layout:
//   0  mesh_mint (32)
//   32 micros_per_ms (u64)
//   40 micros_per_symbol (u64)
//   48 max_claim_ms (u64)
//   56 min_witnesses (u8)
//   57 bump (u8)
//   58 mint_bump (u8)
//   59 version (u8)
//   60..64 reserved
const CFG_MINT: usize = 0;
const CFG_MICROS_PER_MS: usize = 32;
const CFG_MICROS_PER_SYMBOL: usize = 40;
const CFG_MAX_CLAIM_MS: usize = 48;
const CFG_MIN_WITNESSES: usize = 56;
const CFG_BUMP: usize = 57;
const CFG_MINT_BUMP: usize = 58;

// Presence layout:
//   0  owner (32)
//   32 last_claim_ts (i64, unix seconds)
//   40 total_claimed_ms (u64)
//   48 claim_count (u64)
//   56 bump (u8)
//   57..64 reserved
const PRES_USER: usize = 0;
const PRES_LAST_TS: usize = 32;
const PRES_TOTAL_MS: usize = 40;
const PRES_COUNT: usize = 48;
const PRES_BUMP: usize = 56;

// Escrow layout:
//   0  buyer (32)
//   32 provider (32)
//   64 escrow_id (u64)
//   72 amount_micros (u64)
//   80 release_after (i64, unix seconds)
//   88 created_at (i64, unix seconds)
//   96 status (u8)
//   97 bump (u8)
//   98 terms_hash (32)
//   130..136 reserved
const ESC_BUYER: usize = 0;
const ESC_PROVIDER: usize = 32;
const ESC_ID: usize = 64;
const ESC_AMOUNT: usize = 72;
const ESC_RELEASE_AFTER: usize = 80;
const ESC_CREATED_AT: usize = 88;
const ESC_STATUS: usize = 96;
const ESC_BUMP: usize = 97;
const ESC_TERMS: usize = 98;

entrypoint!(process_instruction);

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    input: &[u8],
) -> ProgramResult {
    let (&tag, rest) = input
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    match tag {
        0 => initialize(program_id, accounts, rest),
        1 => claim_uptime(program_id, accounts, rest),
        2 => pay_symbols(program_id, accounts, rest),
        3 => open_escrow(program_id, accounts, rest),
        4 => release_escrow(program_id, accounts, rest),
        5 => refund_escrow(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn read_u64(data: &[u8], at: usize) -> Result<u64, ProgramError> {
    let slice = data
        .get(at..at + 8)
        .ok_or(ProgramError::InvalidInstructionData)?;
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(slice);
    Ok(u64::from_le_bytes(bytes))
}

fn read_i64(data: &[u8], at: usize) -> Result<i64, ProgramError> {
    let slice = data
        .get(at..at + 8)
        .ok_or(ProgramError::InvalidInstructionData)?;
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(slice);
    Ok(i64::from_le_bytes(bytes))
}

fn u64_at(data: &[u8], at: usize) -> u64 {
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&data[at..at + 8]);
    u64::from_le_bytes(bytes)
}

fn i64_at(data: &[u8], at: usize) -> i64 {
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&data[at..at + 8]);
    i64::from_le_bytes(bytes)
}

fn write_u64(data: &mut [u8], at: usize, value: u64) {
    data[at..at + 8].copy_from_slice(&value.to_le_bytes());
}

fn write_i64(data: &mut [u8], at: usize, value: i64) {
    data[at..at + 8].copy_from_slice(&value.to_le_bytes());
}

fn create_program_account<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system_program: &AccountInfo<'a>,
    space: usize,
    signer_seeds: &[&[u8]],
) -> ProgramResult {
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(space);
    let ix = system_instruction::create_account(
        payer.key,
        target.key,
        lamports,
        space as u64,
        program_id,
    );
    invoke_signed(
        &ix,
        &[payer.clone(), target.clone(), system_program.clone()],
        &[signer_seeds],
    )
}

/// Derive the canonical associated token account for `wallet` and `mint`.
pub fn associated_token_address(wallet: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[
            wallet.as_ref(),
            spl_token::id().as_ref(),
            mint.as_ref(),
        ],
        &ATA_PROGRAM_ID,
    )
    .0
}

/// Create `ata` if it does not exist yet. The caller must already have checked
/// that `ata` is the canonical ATA for `wallet` + `mint`.
fn create_ata_if_needed<'a>(
    payer: &AccountInfo<'a>,
    ata: &AccountInfo<'a>,
    wallet: &AccountInfo<'a>,
    mint: &AccountInfo<'a>,
    system_program: &AccountInfo<'a>,
    token_program: &AccountInfo<'a>,
    associated_program: &AccountInfo<'a>,
) -> ProgramResult {
    if !ata.data_is_empty() {
        return Ok(());
    }
    if *associated_program.key != ATA_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let ix = solana_program::instruction::Instruction {
        program_id: ATA_PROGRAM_ID,
        accounts: vec![
            solana_program::instruction::AccountMeta::new(*payer.key, true),
            solana_program::instruction::AccountMeta::new(*ata.key, false),
            solana_program::instruction::AccountMeta::new_readonly(*wallet.key, false),
            solana_program::instruction::AccountMeta::new_readonly(*mint.key, false),
            solana_program::instruction::AccountMeta::new_readonly(*system_program.key, false),
            solana_program::instruction::AccountMeta::new_readonly(*token_program.key, false),
        ],
        data: Vec::new(),
    };
    invoke(
        &ix,
        &[
            payer.clone(),
            ata.clone(),
            wallet.clone(),
            mint.clone(),
            system_program.clone(),
            token_program.clone(),
        ],
    )
}

fn config_bump(program_id: &Pubkey, config: &AccountInfo) -> Result<u8, ProgramError> {
    let (expected, bump) = Pubkey::find_program_address(&[CONFIG_SEED], program_id);
    if expected != *config.key || config.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    if config.data_is_empty() {
        return Err(ProgramError::UninitializedAccount);
    }
    let data = config.try_borrow_data()?;
    if data.len() < CONFIG_SPACE {
        return Err(ProgramError::InvalidAccountData);
    }
    if data[CFG_BUMP] != bump {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(bump)
}

fn config_pubkey(
    program_id: &Pubkey,
    config: &AccountInfo,
    at: usize,
) -> Result<Pubkey, ProgramError> {
    let (expected, _bump) = Pubkey::find_program_address(&[CONFIG_SEED], program_id);
    if expected != *config.key || config.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    if config.data_is_empty() {
        return Err(ProgramError::UninitializedAccount);
    }
    let data = config.try_borrow_data()?;
    if data.len() < CONFIG_SPACE {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&data[at..at + 32]);
    Ok(Pubkey::new_from_array(bytes))
}

fn config_values(
    program_id: &Pubkey,
    config: &AccountInfo,
) -> Result<(Pubkey, u64, u64, u64, u8, u8), ProgramError> {
    let (expected, bump) = Pubkey::find_program_address(&[CONFIG_SEED], program_id);
    if expected != *config.key || config.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    if config.data_is_empty() {
        return Err(ProgramError::UninitializedAccount);
    }
    let data = config.try_borrow_data()?;
    if data.len() < CONFIG_SPACE {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut mint_bytes = [0u8; 32];
    mint_bytes.copy_from_slice(&data[CFG_MINT..CFG_MINT + 32]);
    let mint = Pubkey::new_from_array(mint_bytes);
    if data[CFG_BUMP] != bump {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok((
        mint,
        u64_at(&data, CFG_MICROS_PER_MS),
        u64_at(&data, CFG_MICROS_PER_SYMBOL),
        u64_at(&data, CFG_MAX_CLAIM_MS),
        data[CFG_MIN_WITNESSES],
        data[CFG_MINT_BUMP],
    ))
}

fn initialize(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // micros_per_ms(8) micros_per_symbol(8) max_claim_ms(8) min_witnesses(1)
    if data.len() < 25 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let micros_per_ms = read_u64(data, 0)?;
    let micros_per_symbol = read_u64(data, 8)?;
    let max_claim_ms = read_u64(data, 16)?;
    let min_witnesses = data[24];
    if micros_per_ms == 0 || micros_per_symbol == 0 {
        return Err(ProgramError::InvalidInstructionData);
    }
    if max_claim_ms == 0 || max_claim_ms > MAX_CLAIM_MS_LIMIT {
        return Err(ProgramError::InvalidInstructionData);
    }
    if min_witnesses == 0 || (min_witnesses as usize) > MAX_WITNESSES {
        return Err(ProgramError::InvalidInstructionData);
    }

    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let mesh_mint = next_account_info(iter)?;
    let payer = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;

    if !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *system_program.key != solana_program::system_program::id()
        || *token_program.key != spl_token::id()
    {
        return Err(ProgramError::IncorrectProgramId);
    }
    let (expected_config, config_bump) =
        Pubkey::find_program_address(&[CONFIG_SEED], program_id);
    if expected_config != *config.key {
        return Err(ProgramError::InvalidSeeds);
    }
    let (expected_mint, mint_bump) =
        Pubkey::find_program_address(&[MINT_SEED], program_id);
    if expected_mint != *mesh_mint.key {
        return Err(ProgramError::InvalidSeeds);
    }
    if !config.data_is_empty() || !mesh_mint.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    create_program_account(
        program_id,
        payer,
        config,
        system_program,
        CONFIG_SPACE,
        &[CONFIG_SEED, &[config_bump]],
    )?;
    // Create the MESH mint owned by the SPL token program, with the config PDA
    // as mint authority. No human key can mint.
    create_program_account(
        &spl_token::id(),
        payer,
        mesh_mint,
        system_program,
        Mint::LEN,
        &[MINT_SEED, &[mint_bump]],
    )?;
    let ix = spl_token::instruction::initialize_mint2(
        &spl_token::id(),
        mesh_mint.key,
        config.key,
        None,
        MESH_DECIMALS,
    )?;
    invoke(
        &ix,
        &[mesh_mint.clone(), token_program.clone()],
    )?;

    {
        let mut buf = config.try_borrow_mut_data()?;
        buf[CFG_MINT..CFG_MINT + 32].copy_from_slice(mesh_mint.key.as_ref());
        write_u64(&mut buf, CFG_MICROS_PER_MS, micros_per_ms);
        write_u64(&mut buf, CFG_MICROS_PER_SYMBOL, micros_per_symbol);
        write_u64(&mut buf, CFG_MAX_CLAIM_MS, max_claim_ms);
        buf[CFG_MIN_WITNESSES] = min_witnesses;
        buf[CFG_BUMP] = config_bump;
        buf[CFG_MINT_BUMP] = mint_bump;
        buf[59] = 1;
    }
    msg!(
        "MESH_INIT mint={} micros_per_ms={} micros_per_symbol={} max_claim_ms={} min_witnesses={}",
        mesh_mint.key,
        micros_per_ms,
        micros_per_symbol,
        max_claim_ms,
        min_witnesses
    );
    Ok(())
}

fn claim_uptime(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // claimed_ms(8)
    if data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let claimed_ms = read_u64(data, 0)?;
    if claimed_ms == 0 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let presence = next_account_info(iter)?;
    let mesh_mint = next_account_info(iter)?;
    let user_mesh = next_account_info(iter)?;
    let user = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let associated_program = next_account_info(iter)?;

    if !user.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *token_program.key != spl_token::id()
        || *system_program.key != solana_program::system_program::id()
    {
        return Err(ProgramError::IncorrectProgramId);
    }

    let (cfg_mint, micros_per_ms, _micros_per_symbol, max_claim_ms, min_witnesses, _mint_bump) =
        config_values(program_id, config)?;
    if cfg_mint != *mesh_mint.key {
        return Err(ProgramError::InvalidAccountData);
    }
    if claimed_ms > max_claim_ms {
        return Err(ProgramError::InvalidInstructionData);
    }
    if user_mesh.key != &associated_token_address(user.key, &cfg_mint) {
        return Err(ProgramError::InvalidSeeds);
    }

    // Every remaining account is a witness. Witnesses must be distinct signers
    // other than the claiming device.
    let mut witnesses: Vec<Pubkey> = Vec::new();
    for witness in iter {
        if !witness.is_signer {
            return Err(ProgramError::MissingRequiredSignature);
        }
        if witness.key == user.key {
            return Err(ProgramError::InvalidInstructionData);
        }
        if witnesses.iter().any(|k| k == witness.key) {
            return Err(ProgramError::InvalidInstructionData);
        }
        witnesses.push(*witness.key);
        if witnesses.len() > MAX_WITNESSES {
            return Err(ProgramError::InvalidInstructionData);
        }
    }
    if witnesses.len() < min_witnesses as usize {
        return Err(ProgramError::InvalidInstructionData);
    }

    let (expected_presence, presence_bump) =
        Pubkey::find_program_address(&[PRESENCE_SEED, user.key.as_ref()], program_id);
    if expected_presence != *presence.key {
        return Err(ProgramError::InvalidSeeds);
    }
    if presence.data_is_empty() {
        create_program_account(
            program_id,
            user,
            presence,
            system_program,
            PRESENCE_SPACE,
            &[PRESENCE_SEED, user.key.as_ref(), &[presence_bump]],
        )?;
    } else if presence.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }

    let now = Clock::get()?.unix_timestamp;
    let (credited_ms, total_ms) = {
        let mut buf = presence.try_borrow_mut_data()?;
        if buf.len() < PRESENCE_SPACE {
            return Err(ProgramError::InvalidAccountData);
        }
        let owner = Pubkey::new_from_array(buf[PRES_USER..PRES_USER + 32].try_into().unwrap());
        if owner != Pubkey::default() && owner != *user.key {
            return Err(ProgramError::InvalidAccountData);
        }
        let last_ts = i64_at(&buf, PRES_LAST_TS);
        if last_ts > 0 {
            // No future-dated replay and no claiming more wall-clock time than
            // has actually elapsed between consecutive claims.
            if now < last_ts {
                return Err(ProgramError::InvalidAccountData);
            }
            let elapsed_ms = (now - last_ts) as u64 * 1000;
            if claimed_ms > elapsed_ms {
                return Err(ProgramError::InvalidInstructionData);
            }
        }
        let total_before = u64_at(&buf, PRES_TOTAL_MS);
        let total = total_before
            .checked_add(claimed_ms)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        let count = u64_at(&buf, PRES_COUNT)
            .checked_add(1)
            .ok_or(ProgramError::ArithmeticOverflow)?;
        buf[PRES_USER..PRES_USER + 32].copy_from_slice(user.key.as_ref());
        write_i64(&mut buf, PRES_LAST_TS, now);
        write_u64(&mut buf, PRES_TOTAL_MS, total);
        write_u64(&mut buf, PRES_COUNT, count);
        buf[PRES_BUMP] = presence_bump;
        (claimed_ms, total)
    };

    let amount_micros = claimed_ms
        .checked_mul(micros_per_ms)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    if amount_micros == 0 {
        return Err(ProgramError::InvalidInstructionData);
    }

    create_ata_if_needed(
        user,
        user_mesh,
        user,
        mesh_mint,
        system_program,
        token_program,
        associated_program,
    )?;

    let bump = config_bump(program_id, config)?;
    let ix = spl_token::instruction::mint_to(
        &spl_token::id(),
        mesh_mint.key,
        user_mesh.key,
        config.key,
        &[],
        amount_micros,
    )?;
    invoke_signed(
        &ix,
        &[
            mesh_mint.clone(),
            user_mesh.clone(),
            config.clone(),
            token_program.clone(),
        ],
        &[&[CONFIG_SEED, &[bump]]],
    )?;

    msg!(
        "MESH_UPTIME claimed_ms={} minted={} witnesses={} total_ms={}",
        credited_ms,
        amount_micros,
        witnesses.len(),
        total_ms
    );
    Ok(())
}

fn pay_symbols(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // symbols(8)
    if data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let symbols = read_u64(data, 0)?;
    if symbols == 0 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let sender = next_account_info(iter)?;
    let sender_mesh = next_account_info(iter)?;
    let provider_mesh = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;

    if !sender.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *token_program.key != spl_token::id() {
        return Err(ProgramError::IncorrectProgramId);
    }
    let (_mint, _micros_per_ms, micros_per_symbol, _max_claim_ms, _min_witnesses, _mint_bump) =
        config_values(program_id, config)?;
    let amount_micros = symbols
        .checked_mul(micros_per_symbol)
        .ok_or(ProgramError::ArithmeticOverflow)?;
    if amount_micros == 0 {
        return Err(ProgramError::InvalidInstructionData);
    }
    if sender_mesh.key == provider_mesh.key {
        return Err(ProgramError::InvalidInstructionData);
    }
    // Ensure both accounts belong to the same MESH mint; SPL transfer also
    // checks this, but we reject mismatched accounts early.
    let src = spl_token::state::Account::unpack(&sender_mesh.try_borrow_data()?)?;
    let dst = spl_token::state::Account::unpack(&provider_mesh.try_borrow_data()?)?;
    let cfg_mint = config_pubkey(program_id, config, CFG_MINT)?;
    if src.mint != cfg_mint || dst.mint != cfg_mint {
        return Err(ProgramError::InvalidAccountData);
    }

    let ix = spl_token::instruction::transfer(
        &spl_token::id(),
        sender_mesh.key,
        provider_mesh.key,
        sender.key,
        &[],
        amount_micros,
    )?;
    invoke(
        &ix,
        &[
            sender_mesh.clone(),
            provider_mesh.clone(),
            sender.clone(),
            token_program.clone(),
        ],
    )?;
    msg!(
        "MESH_SYMBOLS sender={} provider_mesh={} symbols={} paid={}",
        sender.key,
        provider_mesh.key,
        symbols,
        amount_micros
    );
    Ok(())
}

fn open_escrow(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    // escrow_id(8) amount_micros(8) release_after(8) terms_hash(32)
    if data.len() < 56 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let escrow_id = read_u64(data, 0)?;
    let amount_micros = read_u64(data, 8)?;
    let release_after = read_i64(data, 16)?;
    let terms_hash = &data[24..56];
    if amount_micros == 0 {
        return Err(ProgramError::InvalidInstructionData);
    }

    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let mesh_mint = next_account_info(iter)?;
    let escrow = next_account_info(iter)?;
    let escrow_vault = next_account_info(iter)?;
    let buyer = next_account_info(iter)?;
    let buyer_mesh = next_account_info(iter)?;
    let provider = next_account_info(iter)?;
    let system_program = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;
    let associated_program = next_account_info(iter)?;

    if !buyer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *token_program.key != spl_token::id()
        || *system_program.key != solana_program::system_program::id()
    {
        return Err(ProgramError::IncorrectProgramId);
    }
    let cfg_mint = config_pubkey(program_id, config, CFG_MINT)?;
    if cfg_mint != *mesh_mint.key {
        return Err(ProgramError::InvalidAccountData);
    }
    let id_bytes = escrow_id.to_le_bytes();
    let (expected, bump) = Pubkey::find_program_address(
        &[ESCROW_SEED, buyer.key.as_ref(), &id_bytes],
        program_id,
    );
    if expected != *escrow.key {
        return Err(ProgramError::InvalidSeeds);
    }
    if !escrow.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    if provider.key == buyer.key {
        return Err(ProgramError::InvalidInstructionData);
    }
    if escrow_vault.key != &associated_token_address(escrow.key, &cfg_mint) {
        return Err(ProgramError::InvalidSeeds);
    }
    if buyer_mesh.key != &associated_token_address(buyer.key, &cfg_mint) {
        return Err(ProgramError::InvalidSeeds);
    }

    let now = Clock::get()?.unix_timestamp;
    create_program_account(
        program_id,
        buyer,
        escrow,
        system_program,
        ESCROW_SPACE,
        &[ESCROW_SEED, buyer.key.as_ref(), &id_bytes, &[bump]],
    )?;
    create_ata_if_needed(
        buyer,
        escrow_vault,
        escrow,
        mesh_mint,
        system_program,
        token_program,
        associated_program,
    )?;

    let ix = spl_token::instruction::transfer(
        &spl_token::id(),
        buyer_mesh.key,
        escrow_vault.key,
        buyer.key,
        &[],
        amount_micros,
    )?;
    invoke(
        &ix,
        &[
            buyer_mesh.clone(),
            escrow_vault.clone(),
            buyer.clone(),
            token_program.clone(),
        ],
    )?;

    {
        let mut buf = escrow.try_borrow_mut_data()?;
        buf[ESC_BUYER..ESC_BUYER + 32].copy_from_slice(buyer.key.as_ref());
        buf[ESC_PROVIDER..ESC_PROVIDER + 32].copy_from_slice(provider.key.as_ref());
        write_u64(&mut buf, ESC_ID, escrow_id);
        write_u64(&mut buf, ESC_AMOUNT, amount_micros);
        write_i64(&mut buf, ESC_RELEASE_AFTER, release_after);
        write_i64(&mut buf, ESC_CREATED_AT, now);
        buf[ESC_STATUS] = ESCROW_OPEN;
        buf[ESC_BUMP] = bump;
        buf[ESC_TERMS..ESC_TERMS + 32].copy_from_slice(terms_hash);
    }
    msg!(
        "MESH_ESCROW_OPEN id={} buyer={} provider={} amount={} release_after={}",
        escrow_id,
        buyer.key,
        provider.key,
        amount_micros,
        release_after
    );
    Ok(())
}

fn load_escrow(escrow: &AccountInfo) -> Result<(Pubkey, Pubkey, u64, u64, i64, u8, u8), ProgramError> {
    let data = escrow.try_borrow_data()?;
    if data.len() < ESCROW_SPACE {
        return Err(ProgramError::InvalidAccountData);
    }
    let mut buyer = [0u8; 32];
    buyer.copy_from_slice(&data[ESC_BUYER..ESC_BUYER + 32]);
    let mut provider = [0u8; 32];
    provider.copy_from_slice(&data[ESC_PROVIDER..ESC_PROVIDER + 32]);
    Ok((
        Pubkey::new_from_array(buyer),
        Pubkey::new_from_array(provider),
        u64_at(&data, ESC_ID),
        u64_at(&data, ESC_AMOUNT),
        i64_at(&data, ESC_RELEASE_AFTER),
        data[ESC_STATUS],
        data[ESC_BUMP],
    ))
}

fn release_escrow(program_id: &Pubkey, accounts: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let escrow = next_account_info(iter)?;
    let escrow_vault = next_account_info(iter)?;
    let provider_mesh = next_account_info(iter)?;
    let caller = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;

    if !caller.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *token_program.key != spl_token::id() {
        return Err(ProgramError::IncorrectProgramId);
    }
    if escrow.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    let cfg_mint = config_pubkey(program_id, config, CFG_MINT)?;
    let (buyer, provider, escrow_id, _amount, release_after, status, bump) = load_escrow(escrow)?;
    if status != ESCROW_OPEN {
        return Err(ProgramError::InvalidAccountData);
    }
    if escrow_vault.key != &associated_token_address(escrow.key, &cfg_mint)
        || provider_mesh.key != &associated_token_address(&provider, &cfg_mint)
    {
        return Err(ProgramError::InvalidSeeds);
    }
    let now = Clock::get()?.unix_timestamp;
    let authorized = *caller.key == buyer
        || (*caller.key == provider && now >= release_after);
    if !authorized {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let amount = u64_at(&escrow.try_borrow_data()?, ESC_AMOUNT);
    let id_bytes = escrow_id.to_le_bytes();
    let ix = spl_token::instruction::transfer(
        &spl_token::id(),
        escrow_vault.key,
        provider_mesh.key,
        escrow.key,
        &[],
        amount,
    )?;
    invoke_signed(
        &ix,
        &[
            escrow_vault.clone(),
            provider_mesh.clone(),
            escrow.clone(),
            token_program.clone(),
        ],
        &[&[ESCROW_SEED, buyer.as_ref(), &id_bytes, &[bump]]],
    )?;
    {
        let mut buf = escrow.try_borrow_mut_data()?;
        buf[ESC_STATUS] = ESCROW_RELEASED;
    }
    msg!(
        "MESH_ESCROW_RELEASE id={} provider={} amount={}",
        escrow_id,
        provider,
        amount
    );
    Ok(())
}

fn refund_escrow(program_id: &Pubkey, accounts: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    let iter = &mut accounts.iter();
    let config = next_account_info(iter)?;
    let escrow = next_account_info(iter)?;
    let escrow_vault = next_account_info(iter)?;
    let buyer_mesh = next_account_info(iter)?;
    let buyer = next_account_info(iter)?;
    let token_program = next_account_info(iter)?;

    if !buyer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *token_program.key != spl_token::id() {
        return Err(ProgramError::IncorrectProgramId);
    }
    if escrow.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    let cfg_mint = config_pubkey(program_id, config, CFG_MINT)?;
    let (escrow_buyer, _provider, escrow_id, amount, _release_after, status, bump) =
        load_escrow(escrow)?;
    if status != ESCROW_OPEN {
        return Err(ProgramError::InvalidAccountData);
    }
    if *buyer.key != escrow_buyer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if escrow_vault.key != &associated_token_address(escrow.key, &cfg_mint)
        || buyer_mesh.key != &associated_token_address(buyer.key, &cfg_mint)
    {
        return Err(ProgramError::InvalidSeeds);
    }
    let id_bytes = escrow_id.to_le_bytes();
    let ix = spl_token::instruction::transfer(
        &spl_token::id(),
        escrow_vault.key,
        buyer_mesh.key,
        escrow.key,
        &[],
        amount,
    )?;
    invoke_signed(
        &ix,
        &[
            escrow_vault.clone(),
            buyer_mesh.clone(),
            escrow.clone(),
            token_program.clone(),
        ],
        &[&[ESCROW_SEED, escrow_buyer.as_ref(), &id_bytes, &[bump]]],
    )?;
    {
        let mut buf = escrow.try_borrow_mut_data()?;
        buf[ESC_STATUS] = ESCROW_REFUNDED;
    }
    msg!(
        "MESH_ESCROW_REFUND id={} buyer={} amount={}",
        escrow_id,
        escrow_buyer,
        amount
    );
    Ok(())
}
